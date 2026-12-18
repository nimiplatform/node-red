import './overlay/styles.css';
import { initNimiShellForNativeRenderer } from './nimi/shell-bootstrap.js';
import { mountNodeRedOverlayApp } from './overlay/app.js';

initNimiShellForNativeRenderer();

const mountPoint = document.getElementById('app');
if (mountPoint) {
  mountNodeRedOverlayApp(mountPoint);
}
