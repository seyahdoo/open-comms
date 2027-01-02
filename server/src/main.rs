mod account;
mod auth;
mod block;
mod calendar;
mod call;
mod chat;
mod config;
mod devices;
mod direct;
mod emoji;
mod error;
mod events;
mod files;
mod gif;
mod guild;
mod later;
mod log;
mod mention;
mod order;
mod poll;
mod preview;
mod profile;
mod push;
mod recovery;
mod search;
mod second_factor;
mod section;
mod sfu;
mod sound;
mod status;
mod ws;

use std::sync::Arc;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderName, HeaderValue, header},
    response::Response,
    routing::{delete, get, patch, post, put},
};
use mongodb::Database;
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
};
use tracing::info;

use crate::{config::Config, events::Bus, sfu::SfuHandle};

/// Everything a request handler can reach. Cheap to clone.
#[derive(Clone)]
pub struct App {
    pub db: Database,
    pub bus: Bus,
    pub sfu: SfuHandle,
    pub rings: call::Rings,
    pub push: push::Push,
    pub alarm: later::Alarm,
    pub presence: profile::Presences,
    pub previews: preview::Previews,
    /// Largest file that can be attached to a message, in bytes.
    pub max_upload: u64,
    /// For searching GIFs, if that is set up.
    pub gif_key: Option<Arc<str>>,
    /// Caps concurrent password hashing, which is deliberately slow and memory hungry.
    pub hashing: Arc<tokio::sync::Semaphore>,
    pub attempts: Arc<auth::Attempts>,
    /// Announces that a user's login sessions have ended.
    pub revoked: tokio::sync::broadcast::Sender<auth::Revoked>,
}

impl App {
    /// Closes the connections of login sessions that have ended.
    pub fn revoke(&self, ended: auth::Revoked) {
        // An error only means that nobody is connected.
        let _ = self.revoked.send(ended);
    }
}

/// What pages of this app may load. WebAssembly is for the noise removal in calls. Other sites are only among it when GIFs are set up.
fn content_policy(gifs: bool) -> String {
    let (search, pictures) = if gifs {
        let hosts = gif::HOSTS.map(|host| format!(" https://{host}"));
        (format!(" {}", gif::SEARCH), hosts.concat())
    } else {
        Default::default()
    };
    format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:{search}; \
         media-src 'self' blob: mediastream:; img-src 'self' data: blob:{pictures}; \
         frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,str0m=warn,is=warn".into()),
        )
        .init();

    let mut args = std::env::args().skip(1);
    if let Some(command) = args.next() {
        return match (command.as_str(), args.next()) {
            ("reset-password", Some(name)) => {
                auth::reset_password(&config::database().await?, &name).await
            }
            ("make-owner", Some(name)) => {
                guild::make_owner(&config::database().await?, &name).await
            }
            ("make-runner", Some(name)) => {
                recovery::make_runner(&config::database().await?, &name).await
            }
            ("invite", None) => auth::print_invite(&config::database().await?).await,
            _ => {
                anyhow::bail!(
                    "usage: open-comms [invite | reset-password NAME | make-owner NAME | make-runner NAME]"
                )
            }
        };
    }

    let config = Config::from_env().await?;

    let db = config::database().await?;
    auth::prepare(&db).await?;
    let original = guild::prepare(&db).await?;
    chat::prepare(&db, original).await?;
    recovery::prepare(&db, original).await?;
    chat::replace_private_channels(&db)
        .await
        .map_err(|e| anyhow::anyhow!("replacing private channels: {e:?}"))?;
    preview::prepare(&db).await?;
    files::prepare(&db).await?;
    later::prepare(&db).await?;
    calendar::prepare(&db).await?;
    log::prepare(&db).await?;
    block::prepare(&db).await?;

    let push = push::Push::new(&db).await?;

    let bus = Bus::new();
    let silenced = guild::silenced(&db).await?;
    let sfu = sfu::start(
        config.media_port,
        config.media_addrs.clone(),
        bus.clone(),
        silenced,
    )
    .await?;

    let app = App {
        db,
        bus,
        sfu,
        rings: call::Rings::default(),
        push,
        alarm: later::Alarm::default(),
        presence: profile::Presences::default(),
        previews: preview::Previews::new()?,
        max_upload: config.max_upload,
        gif_key: config.gif_key.as_deref().map(Arc::from),
        hashing: Arc::new(tokio::sync::Semaphore::new(4)),
        attempts: Arc::default(),
        revoked: tokio::sync::broadcast::channel(64).0,
    };

    tokio::spawn(profile::watch(app.clone()));
    tokio::spawn(later::watch(app.clone()));
    tokio::spawn(calendar::watch(app.clone()));
    tokio::spawn(status::watch(app.clone()));
    tokio::spawn(guild::moderation::watch(app.clone()));

    let api = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/register", post(auth::register))
        .route("/login", post(auth::login))
        .route("/logout", post(auth::logout))
        .route("/me", get(auth::me))
        .route("/password", post(auth::change_password))
        .route("/me/security", get(recovery::security))
        .route("/me/recovery-codes", post(recovery::create_codes))
        .route("/me/second-factor", put(second_factor::turn_on))
        .route("/me/second-factor/setup", post(second_factor::set_up))
        .route("/me/second-factor/off", post(second_factor::turn_off))
        .route("/recover", post(recovery::recover))
        .route("/resets", post(recovery::create_reset))
        .route("/resets/check", post(recovery::check_reset))
        .route("/resets/use", post(recovery::use_reset))
        .route(
            "/devices",
            get(devices::list).delete(devices::sign_out_others),
        )
        .route("/devices/{id}", delete(devices::sign_out))
        .route(
            "/me/picture",
            put(profile::set_picture).delete(profile::remove_picture),
        )
        .route("/me/bio", put(profile::set_bio))
        .route("/me/status", put(status::set).delete(status::clear))
        .route("/me/delete", post(account::delete))
        .route("/blocks", get(block::list))
        .route("/blocks/{user}", put(block::block).delete(block::unblock))
        .route("/me/quiet", get(status::quiet).put(status::set_quiet))
        .route("/profiles", get(profile::list))
        .route("/pictures/{id}", get(profile::picture))
        .route("/guilds", get(guild::list).post(guild::create))
        .route("/guilds/join", post(guild::join))
        .route("/guilds/{id}", patch(guild::update))
        .route("/guilds/{id}/members", get(guild::list_members))
        .route("/guilds/{id}/members/me", delete(guild::leave))
        .route("/guilds/{id}/members/{user}", delete(guild::remove_member))
        .route("/guilds/{id}/members/{user}/role", put(guild::set_role))
        .route(
            "/guilds/{id}/members/{user}/nickname",
            put(guild::moderation::set_nickname),
        )
        .route(
            "/guilds/{id}/members/{user}/timeout",
            put(guild::moderation::time_out).delete(guild::moderation::end_timeout),
        )
        .route("/guilds/{id}/bans", get(guild::moderation::list_bans))
        .route(
            "/guilds/{id}/bans/{user}",
            put(guild::moderation::ban).delete(guild::moderation::unban),
        )
        .route("/guilds/{id}/log", get(guild::moderation::list_log))
        .route("/guilds/{id}/delete", post(guild::deletion::delete))
        .route("/guilds/{id}/groups", post(guild::create_group))
        .route(
            "/guilds/{id}/groups/{group}",
            patch(guild::update_group).delete(guild::delete_group),
        )
        .route(
            "/guilds/{id}/groups/{group}/members/{user}",
            put(guild::add_to_group).delete(guild::remove_from_group),
        )
        .route(
            "/guilds/{id}/icon",
            put(emoji::set_icon)
                .delete(emoji::remove_icon)
                .layer(DefaultBodyLimit::max(emoji::MAX_ICON + 1)),
        )
        .route(
            "/guilds/{id}/emoji",
            // One byte more, so that the answer says what the limit is.
            post(emoji::add).layer(DefaultBodyLimit::max(emoji::MAX_SIZE + 1)),
        )
        .route("/guilds/{id}/emoji/{emoji}", delete(emoji::remove))
        .route(
            "/guilds/{id}/stickers",
            post(emoji::add_sticker).layer(DefaultBodyLimit::max(emoji::MAX_SIZE + 1)),
        )
        .route(
            "/guilds/{id}/stickers/{sticker}",
            delete(emoji::remove_sticker),
        )
        .route("/emoji/{id}", get(emoji::picture))
        .route(
            "/guilds/{id}/sounds",
            post(sound::add).layer(DefaultBodyLimit::max(sound::MAX_SIZE + 1)),
        )
        .route("/guilds/{id}/sounds/{sound}", delete(sound::remove))
        .route("/sounds/{id}", get(sound::download))
        .route("/guilds/{id}/calls/{user}", delete(call::disconnect))
        .route("/guilds/{id}/calls/{user}/channel", put(call::move_to))
        .route(
            "/guilds/{id}/calls/{user}/mute",
            put(call::silence).delete(call::unsilence),
        )
        .route("/guilds/{id}/sections", post(section::add))
        .route(
            "/guilds/{id}/sections/{section}",
            patch(section::update).delete(section::remove),
        )
        .route(
            "/guilds/{id}/invites",
            get(guild::count_invites)
                .post(guild::create_invite)
                .delete(guild::cancel_invites),
        )
        .route(
            "/channels",
            get(chat::list_channels).post(chat::create_channel),
        )
        .route(
            "/channels/{id}",
            patch(chat::update_channel).delete(chat::delete_channel),
        )
        .route(
            "/channels/{id}/archive",
            put(chat::archive).delete(chat::unarchive),
        )
        .route("/channels/{id}/place", put(chat::set_place))
        .route("/channels/{id}/read", put(chat::mark_read))
        .route(
            "/channels/{id}/closed",
            put(chat::close).delete(chat::reopen),
        )
        .route("/channels/{id}/notifications", put(chat::set_level))
        .route("/channels/{id}/rules", put(chat::set_rules))
        .route("/channels/{id}/members", post(direct::add_people))
        .route("/channels/{id}/members/me", delete(direct::leave))
        .route("/channels/{id}/pins", get(chat::list_pins))
        .route("/search", get(search::search))
        .route("/events", get(calendar::list))
        .route("/guilds/{id}/events", post(calendar::create))
        .route(
            "/events/{id}",
            put(calendar::update).delete(calendar::cancel),
        )
        .route("/events/{id}/skip", post(calendar::skip))
        .route(
            "/events/{id}/going",
            put(calendar::go).delete(calendar::stay_away),
        )
        .route("/later", get(later::list))
        .route(
            "/messages/{id}/saved",
            put(later::save).delete(later::unsave),
        )
        .route("/channels/{id}/scheduled", post(later::schedule))
        .route(
            "/scheduled/{id}",
            patch(later::reschedule).delete(later::unschedule),
        )
        .route("/people", get(direct::list_people))
        .route("/chats", post(direct::open))
        .route(
            "/channels/{id}/messages",
            get(chat::list_messages).post(chat::post_message),
        )
        .route("/channels/{id}/posts", get(chat::forum::list_posts))
        .route("/messages/{id}/tags", put(chat::forum::set_tags))
        .route("/unread", get(chat::inbox::unread))
        .route("/mentions", get(chat::inbox::mentions))
        .route(
            "/messages/{id}",
            get(chat::get_message)
                .patch(chat::edit_message)
                .delete(chat::delete_message),
        )
        .route("/messages/{id}/unread", put(chat::mark_unread))
        .route("/channels/{id}/forwards", post(chat::forward))
        .route("/messages/{id}/replies", get(chat::list_replies))
        .route("/messages/{id}/pin", put(chat::pin).delete(chat::unpin))
        .route("/messages/{id}/vote", put(poll::vote))
        .route("/messages/{id}/poll/end", put(poll::close))
        .route("/messages/{id}/previews", delete(chat::remove_previews))
        .route("/previews/{id}", get(preview::image))
        .route("/channels/{id}/files", post(files::upload))
        .route("/files/{id}", get(files::download).delete(files::discard))
        .route(
            "/messages/{id}/reactions/{emoji}",
            put(chat::add_reaction).delete(chat::remove_reaction),
        )
        .route(
            "/push",
            get(push::public_key)
                .put(push::subscribe)
                .delete(push::unsubscribe),
        )
        .route("/channels/{id}/ring", delete(call::decline_ring))
        .route("/ws", get(ws::upgrade))
        .fallback(|| async { error::Error::NotFound("No such endpoint") })
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(app);

    // Their names change with what is in them, so browsers never have to ask for them again. The
    // build also leaves compressed copies next to them.
    let assets = Router::new()
        .fallback_service(
            ServeDir::new(format!("{}/assets", config.web_dir))
                .precompressed_br()
                .precompressed_gzip(),
        )
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            |response: &Response| {
                let found = response.status().is_success();
                found.then(|| HeaderValue::from_static("public, max-age=31536000, immutable"))
            },
        ));
    // Everything else can change with the next version, so browsers ask whether it has.
    let web = Router::new()
        .fallback_service(
            ServeDir::new(&config.web_dir)
                .fallback(ServeFile::new(format!("{}/index.html", config.web_dir))),
        )
        .layer(header_layer(header::CACHE_CONTROL, "no-cache"));

    let router = Router::new()
        .nest("/api", api)
        .nest("/assets", assets)
        .fallback_service(web)
        // Files have a stricter one.
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_str(&content_policy(config.gif_key.is_some()))?,
        ))
        .layer(header_layer(header::X_CONTENT_TYPE_OPTIONS, "nosniff"))
        .layer(header_layer(header::REFERRER_POLICY, "no-referrer"));

    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    info!("listening on http://{}", config.bind);
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await?;
    Ok(())
}

fn header_layer(name: HeaderName, value: &'static str) -> SetResponseHeaderLayer<HeaderValue> {
    SetResponseHeaderLayer::overriding(name, HeaderValue::from_static(value))
}

/// Resolves on Ctrl+C or `docker stop`. Open WebSockets would hold a graceful
/// shutdown forever, so the process exits shortly after the signal regardless.
async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;

    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        std::process::exit(0);
    });
}
