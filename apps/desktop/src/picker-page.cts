// Fills pages/picker.html. See picker.ts.

import { ipcRenderer } from 'electron';
import type { Choices } from './picker.js' with { 'resolution-mode': 'import' };

addEventListener('DOMContentLoaded', async () => {
  const { sources, sound }: Choices = await ipcRenderer.invoke('choices');
  const form = document.querySelector('form')!;
  const withSound = document.querySelector<HTMLInputElement>('#sound')!;
  withSound.checked = sound ?? false;
  withSound.parentElement!.hidden = sound === undefined;

  for (const { id, name, picture } of sources) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'source';
    input.value = id;
    input.required = true;
    const image = document.createElement('img');
    image.src = picture;
    image.alt = '';
    const text = document.createElement('span');
    text.textContent = name;
    label.title = name;
    label.append(input, image, text);
    label.addEventListener('dblclick', () => form.requestSubmit());
    document.querySelector(id.startsWith('screen:') ? '#screens' : '#windows')!.append(label);
  }
  document.querySelector<HTMLInputElement>('input[name="source"]')?.click();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = new FormData(form).get('source');
    ipcRenderer.send('choose', { id, sound: withSound.checked });
  });
  document.querySelector('#cancel')!.addEventListener('click', () => close());
  addEventListener('keydown', (e) => e.key === 'Escape' && close());
});
