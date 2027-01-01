import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

test('user and admin pages follow the operating system color scheme', () => {
  for (const file of ['index.html', 'admin.html']) {
    const html = fs.readFileSync(fileURLToPath(new URL(file, root)), 'utf8');
    assert.match(html, /<meta name="color-scheme" content="light dark"/i, `${file} should advertise light and dark control rendering`);
    assert.match(html, /@media\s*\(prefers-color-scheme:\s*light\)/i, `${file} should provide a light palette`);
    assert.match(html, /theme-indicator[^>]*title="外观跟随系统设置"/i, `${file} should explain that the page follows system appearance`);
    assert.match(html, /theme-indicator::before\s*\{[^}]*content:'☾'/i, `${file} should indicate the dark system appearance`);
    assert.match(html, /theme-indicator::before\s*\{[^}]*content:'☀'/i, `${file} should indicate the light system appearance`);
  }
});
