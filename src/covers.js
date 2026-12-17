import {coverUrl} from './model.js';

const CACHE_NAME = 'pixload-covers-v1';
const MAX_CONCURRENT = 6;
const urls = new Set();
let pending = [];
let running = 0;
let generation = 0;

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    pending.push(entry.target);
  }
  pump();
}, {rootMargin: '250px'});

async function load(image, currentGeneration) {
  const url = coverUrl(image.dataset.url);
  if (!url) return;
  const cache = await caches.open(CACHE_NAME).catch(() => null);
  let response = await cache?.match(url);
  if (!response) {
    response = await fetch(url, {credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)});
    if (!response.ok || !/^image\//i.test(response.headers.get('Content-Type') || '')) return;
    if (cache) await cache.put(url, response.clone()).catch(() => {});
  }
  const blob = await response.blob();
  if (currentGeneration !== generation || !image.isConnected) return;
  const objectUrl = URL.createObjectURL(blob);
  urls.add(objectUrl);
  image.addEventListener('load', () => image.classList.add('loaded'), {once: true});
  image.src = objectUrl;
}

function pump() {
  while (running < MAX_CONCURRENT && pending.length) {
    const image = pending.shift();
    if (!image.isConnected) continue;
    running++;
    load(image, generation).catch(() => {}).finally(() => {
      if (!image.hasAttribute('src') && image.isConnected) image.dispatchEvent(new Event('error'));
      running--;
      pump();
    });
  }
}

export function observeCover(image, url) {
  image.dataset.url = url;
  observer.observe(image);
}

export function resetCovers() {
  generation++;
  observer.disconnect();
  pending = [];
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
}
