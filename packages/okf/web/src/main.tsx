/**
 * Entry of the standalone wiki viewer page (PAN-6403). All React code lives in the
 * dashboard frontend tree, so its tests and compiler checks cover it.
 */
import '../../../../src/dashboard/frontend/src/index.css';

import { mountStandaloneWiki } from '../../../../src/dashboard/frontend/src/components/wiki/standalone/mountStandaloneWiki';

mountStandaloneWiki(document.getElementById('root')!);
