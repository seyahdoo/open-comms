// The colours of the app on this device. What they look like is in style.css. `public/theme.js`
// already chooses them while the page loads, so that it does not flash.

import { signal } from '@preact/signals';
import { showColor } from './native';
import { notesOn, setNotes } from './notes';

const THEME = 'theme';

const THEMES = [
  ['system', 'Like the system'],
  ['plaster', 'Plaster'],
  ['night', 'Night'],
  ['brass', 'Brass'],
  ['wire', 'Wireframe'],
  ['gum', 'Gum'],
  ['light', 'Light'],
  ['dark', 'Dark'],
  ['sand', 'Sand'],
  ['rose', 'Rose'],
  ['black', 'Black'],
  ['ocean', 'Ocean'],
  ['forest', 'Forest'],
  ['plum', 'Plum'],
  ['contrast', 'High contrast'],
] as const;
type Theme = (typeof THEMES)[number][0];

const saved = localStorage.getItem(THEME);
const theme = signal<Theme>(THEMES.find(([id]) => id === saved)?.[0] ?? 'system');

const bars = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
const usualBars = bars.map((bar) => bar.content);

/** The bar of the phone or window around the app gets the same colour. */
export function showTheme() {
  document.documentElement.dataset.theme = theme.value;
  const background = getComputedStyle(document.body).backgroundColor;
  bars.forEach((bar, i) => (bar.content = theme.value === 'system' ? usualBars[i]! : background));
  showColor(background);
}

// "Like the system" can change while the app is open.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', showTheme);

function choose(next: Theme) {
  theme.value = next;
  localStorage.setItem(THEME, next);
  showTheme();
}

export function ThemeChoice() {
  return (
    <>
      <small>Only on this device</small>
      <div class="themes" role="radiogroup" aria-label="Theme">
        {THEMES.map(([id, name]) => (
          <label key={id} data-theme={id}>
            <input type="radio" name="theme" checked={theme.value === id} onChange={() => choose(id)} />
            <span class="theme-sample" aria-hidden="true">
              <span />
            </span>
            {name}
          </label>
        ))}
      </div>
      <label class="choice">
        <input type="checkbox" checked={notesOn.value} onChange={(e) => setNotes(e.currentTarget.checked)} />
        Buttons play notes, except during calls
      </label>
    </>
  );
}
