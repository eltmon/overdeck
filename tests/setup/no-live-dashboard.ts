import { refuseLoopbackPorts } from './live-dashboard-guard.js';

// The default ports of the dashboard and of its supervisor.
refuseLoopbackPorts([3011, 3012]);
