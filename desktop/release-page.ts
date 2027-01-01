// Where an app that cannot install by itself (a mac) sends the user. Not in update-feed.ts: the installer tests
// replace that file with a local feed.
import {RELEASES} from './update-feed.js';
export const RELEASE_PAGE=`https://github.com/${RELEASES.owner}/${RELEASES.repo}/releases/latest`;
