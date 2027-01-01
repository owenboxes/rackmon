// Entry of the mac guard (mac-guard.ts), bundled by build.ts into runtime/desktop/job-guard.mjs. Nothing else imports
// it, so it needs no "am I the script that was run" test, which a path through a symbolic link would fail.
import {guard} from './mac-guard.js';
process.exit(await guard(process.argv.slice(2)));
