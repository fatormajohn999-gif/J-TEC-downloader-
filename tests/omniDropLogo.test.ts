import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OmniDropLogo } from '../src/components/OmniDropLogo.tsx';
import { BootSplash } from '../src/components/BootSplash.tsx';
import { Header } from '../src/components/Header.tsx';

const ROOT = process.cwd();

function assertPureVectorSvg(markup: string, label: string) {
  assert.match(markup, /<svg\b/i, `${label} must render an <svg> element`);
  assert.doesNotMatch(markup, /<image\b/i, `${label} must not embed raster <image> elements`);
  assert.doesNotMatch(markup, /data:image\//i, `${label} must not embed raster data URLs`);
  assert.doesNotMatch(markup, /\.(png|jpe?g|webp)/i, `${label} must not reference raster images`);
  assert.doesNotMatch(markup, /<filter\b/i, `${label} must not add filter/glow effects`);
  assert.ok(markup.includes('#FD4C1A'), `${label} must use the orange #FD4C1A circular emblem`);
  assert.ok(markup.includes('#FFFFFF'), `${label} must use pure #FFFFFF foreground shapes`);
  assert.match(markup, /<circle\b/i, `${label} must render the circular emblem with <circle>`);
  assert.match(markup, /<path\b/i, `${label} must render vector shapes with <path>`);
}

test('OmniDropLogo renders pure vector variants faithful to the reference artwork', () => {
  const fullHtml = renderToStaticMarkup(React.createElement(OmniDropLogo, { variant: 'full' }));
  assertPureVectorSvg(fullHtml, 'OmniDropLogo(full)');
  assert.ok(fullHtml.includes('viewBox="0 0 1024 1024"'));
  assert.ok(fullHtml.includes('#111214'), 'full variant must include dark #111214 background');
  assert.match(fullHtml, /fill-rule="evenodd"/i);

  const fullNoBgHtml = renderToStaticMarkup(
    React.createElement(OmniDropLogo, { variant: 'full', showBackground: false })
  );
  assertPureVectorSvg(fullNoBgHtml, 'OmniDropLogo(full, no background)');
  assert.ok(!fullNoBgHtml.includes('#111214'));

  const horizontalHtml = renderToStaticMarkup(
    React.createElement(OmniDropLogo, { variant: 'horizontal', showBackground: false })
  );
  assertPureVectorSvg(horizontalHtml, 'OmniDropLogo(horizontal)');
  assert.ok(horizontalHtml.includes('viewBox="0 0 1580 400"'));

  const emblemHtml = renderToStaticMarkup(React.createElement(OmniDropLogo, { variant: 'emblem' }));
  assertPureVectorSvg(emblemHtml, 'OmniDropLogo(emblem)');
  assert.ok(emblemHtml.includes('viewBox="308 231 407 407"'));
});

test('BootSplash and Header integrate OmniDropLogo SVG without placeholder play glyphs', () => {
  const splashHtml = renderToStaticMarkup(
    React.createElement(BootSplash, { reduceAnimations: false, onFinish: () => {} })
  );
  assertPureVectorSvg(splashHtml, 'BootSplash');
  assert.ok(!splashHtml.includes('▶'), 'BootSplash should no longer use fallback ▶ text');

  const headerHtml = renderToStaticMarkup(
    React.createElement(Header, { onOpenSettings: () => {}, onOpenSearch: () => {} })
  );
  assertPureVectorSvg(headerHtml, 'Header');
  assert.ok(!headerHtml.includes('▶'), 'Header should no longer use fallback ▶ text');
});

test('Static app and Android icon SVGs use the recreated vector logo without raster embeds', () => {
  const iconFiles = [
    { rel: 'public/icon.svg', expectBg: true, expectEmblem: true },
    { rel: 'public/favicon.svg', expectBg: true, expectEmblem: true },
    { rel: 'assets/icon-foreground.svg', expectBg: false, expectEmblem: true },
    { rel: 'assets/icon-background.svg', expectBg: true, expectEmblem: false },
  ];

  for (const file of iconFiles) {
    const content = fs.readFileSync(path.join(ROOT, file.rel), 'utf8');
    assert.match(content, /<svg\b/i, `${file.rel} must be valid SVG`);
    assert.doesNotMatch(content, /<image\b/i, `${file.rel} must not contain <image>`);
    assert.doesNotMatch(content, /data:image\//i, `${file.rel} must not contain raster data URLs`);
    assert.doesNotMatch(content, /<filter\b/i, `${file.rel} must not contain filter effects`);
    if (file.expectBg) {
      assert.ok(content.includes('#111214'), `${file.rel} must use #111214 background`);
    }
    if (file.expectEmblem) {
      assert.ok(content.includes('#FD4C1A'), `${file.rel} must use #FD4C1A circle`);
      assert.ok(content.includes('#FFFFFF'), `${file.rel} must use #FFFFFF emblem`);
    }
  }
});
