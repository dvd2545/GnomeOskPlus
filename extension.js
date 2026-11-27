import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {KeyboardPanel} from './panel.js';

export default class OskEditor extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._panel = new KeyboardPanel(this._settings, () => this.openPreferences(), this.path);
        this._panel.enable();
    }

    disable() {
        this._panel?.disable();
        this._panel = null;
        this._settings = null;
    }
}
