import { search } from '../bridge.js';
import type { SearchResult } from '../types.js';

let timer: ReturnType<typeof setTimeout> | null = null;
let lastTerm = '';

const RESULTS_WIDTH = 340; // wider than the search box, so long names fit
const FRAME_MARGIN = 8;

/**
 * Keep the results popup inside the frame. It hangs off the search box's right edge and is
 * wider than the box, so once the box has shrunk and moved left in a narrow frame the
 * popup's left edge would leave the frame and the start of every name would be cut off.
 * It is narrowed to what the frame holds, and slid right as far as that takes.
 */
function placeResults(el: HTMLElement) {
  const box = (el.parentElement as HTMLElement).getBoundingClientRect();
  const width = Math.min(RESULTS_WIDTH, document.documentElement.clientWidth - 2 * FRAME_MARGIN);
  el.style.width = `${width}px`;
  // 0 is the popup's right edge on the box's right edge; negative slides it to the right
  el.style.right = `${Math.min(0, box.right - width - FRAME_MARGIN)}px`;
}

export function initSearch(onPick: (result: SearchResult) => void, getEndpoint: () => string) {
  const input = document.getElementById('search-input') as HTMLInputElement;
  const results = document.getElementById('search-results') as HTMLUListElement;

  input.disabled = false;

  input.addEventListener('input', () => {
    if (timer) clearTimeout(timer);
    const term = input.value.trim();
    if (term.length < 2) {
      results.hidden = true;
      return;
    }
    timer = setTimeout(async () => {
      lastTerm = term;
      try {
        const hits = await search(term, getEndpoint());
        if (term !== lastTerm) return; // stale response
        renderResults(results, hits, (r) => {
          results.hidden = true;
          input.value = '';
          onPick(r);
        });
      } catch {
        renderResults(results, [], () => {});
      }
    }, 300);
  });

  document.addEventListener('click', (e) => {
    if (!(e.target as HTMLElement).closest('#search-box')) results.hidden = true;
  });

  // the host can reshape the frame while the results are open
  window.addEventListener('resize', () => {
    if (!results.hidden) placeResults(results);
  });
}

function renderResults(el: HTMLUListElement, hits: SearchResult[], onPick: (r: SearchResult) => void) {
  el.innerHTML = '';
  if (!hits.length) {
    const li = document.createElement('li');
    li.className = 'r-empty';
    li.textContent = 'No matches';
    el.appendChild(li);
  }
  for (const r of hits) {
    const li = document.createElement('li');
    const name = document.createElement('div');
    name.className = 'r-name';
    name.textContent = r.label;
    const sub = document.createElement('div');
    sub.className = 'r-sub';
    sub.textContent = r.sub;
    li.append(name, sub);
    li.addEventListener('click', () => onPick(r));
    el.appendChild(li);
  }
  el.hidden = false;
  placeResults(el);
}
