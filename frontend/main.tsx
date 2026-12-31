import {createRoot} from 'react-dom/client';
import {Root} from './app.js';
import {inDesktop} from './core/desktop.js';
import {applyLook, startLang, startTheme} from './core/prefs.js';

// The desktop window has its own frame and no phone layout, however narrow it is.
if (inDesktop()) document.documentElement.dataset.desktop = '';
applyLook(startLang(), startTheme());
createRoot(document.getElementById('root')!).render(<Root />);
