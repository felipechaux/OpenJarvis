import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer as httpServer } from 'node:http';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: { server: httpServer() }, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
after(() => server.close());
const { LiveButton, LivePanel } = await server.ssrLoadModule('/src/notch/LivePanel.tsx');

function buttons(node) {
  if (!node?.props) return [];
  if (node.type === 'button') return [node.props];
  return [node.props.children].flat().flatMap(buttons);
}

test('expanded notch exposes En vivo even before connecting', async () => {
  globalThis.window = { location: { search: '?open=1&preview=idle' } };
  try {
    const { NotchPage } = await server.ssrLoadModule('/src/notch/NotchPage.tsx');
    const html = renderToStaticMarkup(createElement(NotchPage));
    assert.match(html, /notch__live-toggle/);
    assert.match(html, /En vivo/);
    assert.doesNotMatch(html, /Permitir una vez/);
  } finally {
    delete globalThis.window;
  }
});

test('opening the menu shares nothing and each sharing option requires a separate click', () => {
  const calls = [];
  const props = { send: cmd => calls.push(cmd), toggle: () => calls.push('menu') };
  LiveButton(props).props.onClick({ stopPropagation() {} });
  assert.deepEqual(calls, ['menu']);
  const menu = LivePanel(props);
  assert.match(renderToStaticMarkup(menu), /Gemini Live/);
  assert.match(renderToStaticMarkup(menu), /Ambas pantallas/);
  const [voice, screen, both] = buttons(menu);
  voice.onClick();
  screen.onClick();
  both.onClick();
  assert.deepEqual(calls.slice(1), [
    { type: 'live-start', mode: 'voice' },
    { type: 'live-start', mode: 'screen' },
    { type: 'live-start', mode: 'both' },
  ]);
});

test('notch binds both decisions to the displayed request and exposes stop', () => {
  const calls = [];
  const pending = { id: 'abc', tool: 'computer_task', value: 'Calcula 4 + 5' };
  const props = { live: { pending }, send: cmd => calls.push(cmd) };
  const panel = LivePanel(props);
  assert.match(renderToStaticMarkup(panel), /todas las pantallas/);
  for (const button of buttons(panel)) button.onClick();
  LiveButton(props).props.onClick({ stopPropagation() {} });
  assert.deepEqual(calls, [
    { type: 'live-answer', id: 'abc', allow: false },
    { type: 'live-answer', id: 'abc', allow: true },
    { type: 'stop' },
  ]);
  assert.equal(buttons(LivePanel({ live: { pending: null } })).length, 0);
});
