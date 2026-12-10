// The model file is stored in Git LFS. GitHub Pages returns the small LFS
// pointer for a relative URL, so redirect Three.js' XHR loader to the LFS CDN.
// The local copy in vendor/models/ is tried first, so a proxy that blocks the
// LFS host still gets the model.
(() => {
  const originalOpen = XMLHttpRequest.prototype.open;
  const trafficAsset = 'traffic_rider_npc_vehicles.glb';
  const playerAsset = '2023_lexus_ls_500h.glb';
  const sources = {
    [trafficAsset]: [
      './vendor/models/' + trafficAsset,
      'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/' + trafficAsset
    ],
    [playerAsset]: [
      './vendor/models/' + playerAsset,
      'https://media.githubusercontent.com/media/IM2SKIBIDI4U/Traffic-Racer-2.o/main/' + playerAsset
    ]
  };
  const nextSource = new Map();
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    if (typeof url === 'string') {
      const path = url.split(/[?#]/, 1)[0];
      for (const [name, list] of Object.entries(sources)) {
        if (!path.endsWith('/' + name) && !path.endsWith(name)) continue;
        const step = nextSource.get(name) || 0;
        const pick = list[Math.min(step, list.length - 1)];
        // A failed local read moves the next attempt to the mirror host.
        this.addEventListener('error', () => {
          if (step < list.length - 1) nextSource.set(name, step + 1);
        }, { once: true });
        url = pick;
        break;
      }
    }
    return originalOpen.call(this, method, url, ...rest);
  };
})();
