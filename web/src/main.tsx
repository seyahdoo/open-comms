import { render } from 'preact';
import { App } from './app';
import { startNavigation } from './nav';
import { startNotes } from './notes';
import { start } from './store';
import { showTheme } from './theme';

showTheme();
startNotes();
startNavigation();
render(<App />, document.getElementById('app')!);
void start();
