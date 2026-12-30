use std::{
    env,
    net::{IpAddr, SocketAddr, UdpSocket},
};

use anyhow::{Context, bail};
use tracing::{info, warn};

pub struct Config {
    pub bind: SocketAddr,
    pub web_dir: String,
    /// UDP port for all voice and screen-share traffic.
    pub media_port: u16,
    /// Addresses browsers are told to send media to.
    pub media_addrs: Vec<SocketAddr>,
    /// Largest file that can be attached to a message, in bytes.
    pub max_upload: u64,
    /// For searching GIFs, which is off without it. Everyone who is signed in gets to know it.
    pub gif_key: Option<String>,
}

impl Config {
    pub async fn from_env() -> anyhow::Result<Self> {
        let media_port = var("MEDIA_PORT", "3478").parse().context("MEDIA_PORT")?;
        let max_upload_mb: u32 = var("MAX_UPLOAD_MB", "50")
            .parse()
            .context("MAX_UPLOAD_MB")?;
        Ok(Self {
            bind: var("BIND", "0.0.0.0:8080").parse().context("BIND")?,
            web_dir: var("WEB_DIR", "web/dist"),
            media_port,
            media_addrs: media_addrs(&var("MEDIA_HOST", ""), media_port).await?,
            max_upload: u64::from(max_upload_mb) * 1024 * 1024,
            gif_key: Some(var("KLIPY_KEY", "").trim().to_owned()).filter(|key| !key.is_empty()),
        })
    }
}

pub async fn database() -> mongodb::error::Result<mongodb::Database> {
    let uri = var("MONGODB_URI", "mongodb://localhost:27017");
    let client = mongodb::Client::with_uri_str(uri).await?;
    Ok(client.database(&var("MONGODB_DATABASE", "open_comms_v2")))
}

/// An empty value counts as unset, because Compose passes `${X:-}` through as "".
fn var(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default.to_owned())
}

async fn media_addrs(hosts: &str, port: u16) -> anyhow::Result<Vec<SocketAddr>> {
    let mut addrs = Vec::new();
    for host in hosts.split(',').map(str::trim).filter(|h| !h.is_empty()) {
        let found = tokio::net::lookup_host((host, port))
            .await
            .with_context(|| format!("MEDIA_HOST: cannot resolve {host}"))?
            .find(SocketAddr::is_ipv4);
        let Some(addr) = found else {
            bail!("MEDIA_HOST: {host} has no IPv4 address");
        };
        if !addrs.contains(&addr) {
            addrs.push(addr);
        }
    }
    if addrs.is_empty() {
        let ip = outbound_ip().unwrap_or(IpAddr::from([127, 0, 0, 1]));
        warn!(
            "MEDIA_HOST is not set, so voice uses {ip}. In Docker that is a container address: \
             set MEDIA_HOST to an IP address that browsers can reach."
        );
        addrs.push(SocketAddr::new(ip, port));
    }
    info!("voice traffic is advertised at {addrs:?} (UDP)");
    Ok(addrs)
}

/// The local address used for outbound traffic. Connecting a UDP socket sends nothing.
fn outbound_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    Some(socket.local_addr().ok()?.ip())
}
