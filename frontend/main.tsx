import {createRoot} from 'react-dom/client';
import {Root} from './app.js';
import {applyLook, startLang, startTheme} from './core/prefs.js';

applyLook(startLang(), startTheme());
createRoot(document.getElementById('root')!).render(<Root />);
