// What is behind the links in a message.

import type { Message } from './api';
import { Icon } from './icons';
import * as store from './store';

export function Previews({ message }: { message: Message }) {
  return (
    <div class="previews">
      {message.previews.map((p) => {
        const image = p.image && `/api/previews/${p.image}`;
        return (
          <div key={p.url} class={`preview ${p.title ? '' : 'picture'}`}>
            <a href={p.url} target="_blank" rel="noopener noreferrer">
              {p.title && (
                <span class="preview-text">
                  <small>{p.site}</small>
                  <strong>{p.title}</strong>
                  {p.description && <span class="about">{p.description}</span>}
                </span>
              )}
              {image && <img src={image} alt={p.title ? '' : p.url} loading="lazy" />}
            </a>
            {message.author_id === store.me.value?.id && (
              <button
                class="icon-button"
                aria-label="Remove preview"
                title="Remove preview"
                onClick={() => store.removePreviews(message)}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
