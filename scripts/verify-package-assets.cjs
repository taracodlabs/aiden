'use strict';

const fs = require('node:fs');
const path = require('node:path');

function verifyPackageAssets(root) {
  const required = [
    'bin/aiden-bootstrap.cjs',
    'dist/cli/v4/aidenCLI.js',
    'dashboard-next/out/index.html',
    'dashboard-next/out/onboarding.html',
  ];
  function requireFile(relativePath) {
    const file = path.join(root, relativePath);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Required package asset is missing: ' + relativePath);
    }
    return file;
  }

  for (const file of required) requireFile(file);
  for (const page of required.slice(2)) {
    const html = fs.readFileSync(requireFile(page), 'utf8');
    const assets = Array.from(html.matchAll(/(?:src|href)="(\/_next\/static\/[^"?#]+)(?:[?#][^"]*)?"/g), match => match[1]);
    if (!assets.some(asset => asset.endsWith('.js'))) {
      throw new Error('Required Workbench JavaScript is missing from: ' + page);
    }
    for (const asset of new Set(assets)) requireFile('dashboard-next/out' + asset);
  }
}

if (require.main === module) {
  verifyPackageAssets(path.resolve(__dirname, '..'));
  console.log('Required npm Workbench and CLI assets are present.');
}

module.exports = { verifyPackageAssets };
