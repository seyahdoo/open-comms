// What a right-click offers where the page has no menu of its own.

import { clipboard, Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron';

export function showContextMenu(window: BrowserWindow, params: ContextMenuParams) {
  const { webContents } = window;
  const items: MenuItemConstructorOptions[] = [];
  if (params.misspelledWord) {
    for (const word of params.dictionarySuggestions) {
      items.push({ label: word, click: () => webContents.replaceMisspelling(word) });
    }
    const add = () => webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord);
    items.push(
      { label: 'Add to dictionary', click: add },
      { type: 'separator' },
    );
  }
  if (params.linkURL) {
    items.push({ label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) });
  }
  if (params.mediaType === 'image') {
    items.push({ label: 'Copy picture', click: () => webContents.copyImageAt(params.x, params.y) });
  }
  if (params.isEditable) items.push({ role: 'cut', enabled: params.editFlags.canCut });
  if (params.isEditable || params.selectionText) {
    items.push({ role: 'copy', enabled: params.editFlags.canCopy });
  }
  if (params.isEditable) {
    items.push({ role: 'paste', enabled: params.editFlags.canPaste }, { role: 'selectAll' });
  }
  if (items.length) Menu.buildFromTemplate(items).popup({ window });
}
