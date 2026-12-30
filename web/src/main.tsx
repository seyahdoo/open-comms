import { render } from 'preact';
import { App } from './app';
import { start } from './store';
import { showTheme } from './theme';

showTheme();
render(<App />, document.getElementById('app')!);
void start();
