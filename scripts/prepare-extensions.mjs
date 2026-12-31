import pathUtil from 'node:path';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import Builder from '@turbowarp/extensions/builder';

const mode = 'desktop';
const builder = new Builder(mode);
const build = await builder.build();
console.log(`Built extensions (mode: ${mode})`);

// Always restore the loader logo from art/icon.png so stale copies in node_modules
// or older binary patch contents never win over the current brand icon.
const iconPngPath = pathUtil.join(import.meta.dirname, '../art/icon.png');
const loaderLogoPath = pathUtil.join(import.meta.dirname, '../node_modules/scratch-gui/src/components/loader/logo.png');
if (fs.existsSync(iconPngPath) && fs.existsSync(pathUtil.dirname(loaderLogoPath))) {
  fs.copyFileSync(iconPngPath, loaderLogoPath);
  console.log('Synced node_modules/scratch-gui/src/components/loader/logo.png from art/icon.png');
}
const faviconIcoPath = pathUtil.join(import.meta.dirname, '../docs/favicon.ico');

const outputDirectory = pathUtil.join(import.meta.dirname, '../dist-extensions/');
fs.rmSync(outputDirectory, {
  recursive: true,
  force: true,
});

const brotliCompress = promisify(zlib.brotliCompress);

const exportFile = async (relativePath, file) => {
  // Replace the upstream TurboWarp favicon served on the extension origin with NeoWarp's.
  const contents = relativePath === 'favicon.ico' && fs.existsSync(faviconIcoPath)
    ? await fsPromises.readFile(faviconIcoPath)
    : await file.read();
  console.log(`Generated ${relativePath}`);

  const compressed = await brotliCompress(contents);

  const directoryName = pathUtil.dirname(relativePath);
  await fsPromises.mkdir(pathUtil.join(outputDirectory, directoryName), {
    recursive: true
  });

  await fsPromises.writeFile(pathUtil.join(outputDirectory, `${relativePath}.br`), compressed)

  console.log(`Compressed ${relativePath}`);
};

const promises = Object.entries(build.files).map(([relativePath, file]) => exportFile(relativePath, file));
Promise.all(promises)
  .then(() => {
    console.log(`Exported to ${outputDirectory}`);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
