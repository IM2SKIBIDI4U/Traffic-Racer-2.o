// Start the game after the CrazyGames SDK has finished its own init.
// The SDK Data module must be ready before the game modules read saved
// progress, so that a logged in player's cloud save is loaded first. When the
// SDK is absent, disabled or slow (4 second cap) the game starts as usual.
import { cgSettled } from './crazygames.js?v=8';

// Only the CrazyGames portal can hold a cloud save, and only there is the
// extra wait worth it. Everywhere else the SDK reports "disabled" after a
// slow handshake, so waiting for it just adds dead time to the load screen.
function hostedOnCrazyGames() {
  const hosts = [location.hostname];
  try {
    if (document.referrer) hosts.push(new URL(document.referrer).hostname);
  } catch { /* an unreadable referrer is not the portal */ }
  return hosts.some((host) => /(^|\.)crazygames\.com$/i.test(host));
}

function start() {
  import('./game.js?v=400');
  import('./arena/ui.js?v=45');
}

if (hostedOnCrazyGames()) cgSettled().then(start, start);
else start();
