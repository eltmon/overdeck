/**
 * The one table of the tools Overdeck downloads by itself (PAN-8103): version, source, size, sha256
 * and license. `install.ts` refuses every byte that does not match its row. How to raise a pin, and
 * how to publish a new static Git for Linux: docs/MANAGED-TOOLS.md, which repeats this table.
 *
 * Windows (PAN-8131) has rows for the tools that it needs, for x64 only: Windows on ARM runs them by
 * emulation, and the app reports `x64` there.
 */
export type ManagedToolPlatform = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64' | 'win32-x64';
export type ManagedTool = 'node' | 'git' | 'tmux' | 'herdr' | 'gh' | 'glab' | 'mkcert' | 'ttyd' | 'cliproxy' | 'agy' | 'ollama';

export interface ManagedToolAsset {
  url: string;
  bytes: number;
  sha256: string;
  /** `none`: the download is the binary itself. `7z-exe`: PortableGit, a program that unpacks itself. */
  archive: 'none' | 'tar.gz' | 'tar.zst' | 'zip' | '7z-exe';
  /** Command name → its path inside the archive. */
  links: Record<string, string>;
  /** Where the source is, for a license that asks for an offer of it. Lands beside the tool as `SOURCE.txt`. */
  sourceOffer?: string;
}

export interface ManagedToolSpec {
  /** The name a person reads. */
  label: string;
  version: string;
  license: string;
  /** The oldest version of the user's own tool that is good enough. Absent: any version that answers. */
  minVersion?: string;
  assets: Partial<Record<ManagedToolPlatform, ManagedToolAsset>>;
}

const NODE = '24.24.0';
const nodeAsset = (platform: ManagedToolPlatform, bytes: number, sha256: string): ManagedToolAsset => {
  const folder = `node-v${NODE}-${platform}`;
  return {
    url: `https://nodejs.org/dist/v${NODE}/${folder}.tar.gz`,
    bytes,
    sha256,
    archive: 'tar.gz',
    links: { node: `${folder}/bin/node`, npm: `${folder}/bin/npm`, npx: `${folder}/bin/npx` },
  };
};
const windowsNodeAsset = (bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://nodejs.org/dist/v${NODE}/node-v${NODE}-win-x64.zip`,
  bytes,
  sha256,
  archive: 'zip',
  links: { node: `node-v${NODE}-win-x64/node.exe` },
});

const GIT = '2.56.1';
const macGitAsset = (arch: 'x64' | 'arm64', bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/desktop/dugite-native/releases/download/v${GIT}-1/dugite-native-v${GIT}-43cd244-macOS-${arch}.tar.gz`,
  bytes,
  sha256,
  archive: 'tar.gz',
  links: { git: 'bin/git' },
});

/** Overdeck's own build (.github/workflows/git-static-build.yml): the ready-made ones need the system's libcurl. */
const linuxGitAsset = (arch: 'x86_64' | 'aarch64', bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/eltmon/overdeck/releases/download/git-static-v${GIT}-1/git-static-linux-${arch}.tar.gz`,
  bytes,
  sha256,
  archive: 'tar.gz',
  links: { git: 'bin/git' },
});

/** PortableGit, not MinGit: MinGit has no `bash.exe`, and the panes run Git Bash. */
const windowsGitAsset = (build: number, bytes: number, sha256: string): ManagedToolAsset => {
  const release = `v${GIT}.windows.${build}`;
  return {
    url: `https://github.com/git-for-windows/git/releases/download/${release}/PortableGit-${GIT}.${build}-64-bit.7z.exe`,
    bytes,
    sha256,
    archive: '7z-exe',
    links: { git: 'cmd/git.exe' },
    sourceOffer: `Git for Windows ${GIT}.${build} is free software under the GNU General Public License, version 2; see
LICENSE.txt and the folders usr/share/licenses and ucrt64/share/licenses.

Its complete source is at
https://github.com/git-for-windows/git/releases/tag/${release},
and that of the tools with it at
https://github.com/git-for-windows/MSYS2-packages and
https://github.com/git-for-windows/MINGW-packages.

If you cannot get it there, ask at https://github.com/eltmon/overdeck/issues and we send it to you.
`,
  };
};

const TMUX = '3.8a';
const tmuxAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/tmux/tmux-builds/releases/download/v${TMUX}/tmux-${TMUX}-${name}.tar.gz`,
  bytes,
  sha256,
  archive: 'tar.gz',
  links: { tmux: 'tmux' },
});

const HERDR = '0.9.5';
const herdrAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/herdrdev/herdr/releases/download/v${HERDR}/herdr-${name}`,
  bytes,
  sha256,
  archive: 'none',
  links: { herdr: 'herdr' },
});
/** `herdr.exe` needs the ConPTY files that lie beside it in the zip. */
const windowsHerdrAsset = (bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/herdrdev/herdr/releases/download/v${HERDR}/herdr-windows-x86_64.zip`,
  bytes,
  sha256,
  archive: 'zip',
  links: { herdr: 'herdr.exe' },
});

const GH = '2.108.0';
const ghAsset = (name: string, archive: 'tar.gz' | 'zip', bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/cli/cli/releases/download/v${GH}/gh_${GH}_${name}.${archive}`,
  bytes,
  sha256,
  archive,
  links: { gh: `gh_${GH}_${name}/bin/gh` },
});
const windowsGhAsset = (bytes: number, sha256: string): ManagedToolAsset => ({
  ...ghAsset('windows_amd64', 'zip', bytes, sha256),
  links: { gh: 'bin/gh.exe' },
});

const GLAB = '1.141.0';
const glabAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB}/downloads/glab_${GLAB}_${name}.tar.gz`,
  bytes,
  sha256,
  archive: 'tar.gz',
  links: { glab: 'bin/glab' },
});

const MKCERT = '1.4.4';
const mkcertAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/FiloSottile/mkcert/releases/download/v${MKCERT}/mkcert-v${MKCERT}-${name}`,
  bytes,
  sha256,
  archive: 'none',
  links: { mkcert: 'mkcert' },
});

const TTYD = '1.7.7';
const ttydAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/tsl0922/ttyd/releases/download/${TTYD}/ttyd.${name}`,
  bytes,
  sha256,
  archive: 'none',
  links: { ttyd: 'ttyd' },
});

const CLIPROXY = '8.0.71';
const cliproxyAsset = (name: string, bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CLIPROXY}/CLIProxyAPI_${CLIPROXY}_${name}.tar.gz`,
  bytes,
  sha256,
  archive: 'tar.gz',
  links: { cliproxy: 'cli-proxy-api' },
});
const windowsCliproxyAsset = (bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CLIPROXY}/CLIProxyAPI_${CLIPROXY}_windows_amd64.zip`,
  bytes,
  sha256,
  archive: 'zip',
  links: { cliproxy: 'cli-proxy-api.exe' },
});

/** Google's program for a Google account. Each archive holds one file, called `antigravity`. */
const AGY = '1.6.7';
const agyAsset = (name: string, archive: 'tar.gz' | 'zip', bytes: number, sha256: string): ManagedToolAsset => ({
  url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY}/agy_cli_${name}.${archive}`,
  bytes,
  sha256,
  archive,
  links: { agy: archive === 'zip' ? 'antigravity.exe' : 'antigravity' },
});

/** Large, so it is downloaded only after a yes (PAN-8471). `bin/ollama` finds its libraries in `../lib/ollama`. */
const OLLAMA = '0.40.26';
const ollamaAsset = (
  name: string,
  archive: 'tar.gz' | 'tar.zst' | 'zip',
  program: string,
  bytes: number,
  sha256: string,
): ManagedToolAsset => ({
  url: `https://github.com/ollama/ollama/releases/download/v${OLLAMA}/ollama-${name}`,
  bytes,
  sha256,
  archive,
  links: { ollama: program },
});
/** One file for both kinds of Mac. */
const macOllamaAsset = ollamaAsset('darwin.tgz', 'tar.gz', 'ollama', 199_141_603, '9398294c675959cbe0e01aa87682dc01efd36a38d307eaa7ce1ba4bae040ab3c');

export const MANAGED_TOOLS: Readonly<Record<ManagedTool, ManagedToolSpec>> = {
  node: {
    label: 'Node.js',
    version: NODE,
    license: 'MIT',
    minVersion: '22.16.0',
    assets: {
      'linux-x64': nodeAsset('linux-x64', 58_536_341, 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937'),
      'linux-arm64': nodeAsset('linux-arm64', 58_151_492, 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8'),
      'darwin-x64': nodeAsset('darwin-x64', 54_598_457, '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272'),
      'darwin-arm64': nodeAsset('darwin-arm64', 53_188_409, 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14'),
      'win32-x64': windowsNodeAsset(37_858_374, '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'),
    },
  },
  git: {
    label: 'Git',
    version: GIT,
    license: 'GPL-2.0',
    // `git merge-tree --write-tree`
    minVersion: '2.38.0',
    assets: {
      'linux-x64': linuxGitAsset('x86_64', 17_215_001, '8cd7307ebe7e259ff7bd6b233e5a155b9fe4be4f9650d8ac6c474ffd3731f431'),
      'linux-arm64': linuxGitAsset('aarch64', 16_779_460, '77b72dd87ec7fa46da97de08956ef8e49ea5b06d821cf73de29949d38edd8c03'),
      'darwin-x64': macGitAsset('x64', 67_474_483, '4522e2bdcc52c8f205f5fe561d337a24fa0a16d190ac47eb85fcc09a5fdb9da4'),
      'darwin-arm64': macGitAsset('arm64', 63_505_301, '50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a'),
      'win32-x64': windowsGitAsset(2, 69_576_064, '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391'),
    },
  },
  tmux: {
    label: 'tmux',
    version: TMUX,
    license: 'ISC',
    assets: {
      'linux-x64': tmuxAsset('linux-x86_64', 1_156_604, '246a351ab97115f5ed73b76e34cf483e7fdfbee36ba0b1d2ccac6b3210b59c20'),
      'linux-arm64': tmuxAsset('linux-arm64', 1_153_154, '8ded7724c932105d36caa6a3ba841f9dd4f31ae825c4c5e1edce8fd9a30ecca2'),
      'darwin-x64': tmuxAsset('macos-x86_64', 762_723, 'd672f75b75151c27554ba0bd2ed18077db3d4117546381ec38ae5e669b2a2aba'),
      'darwin-arm64': tmuxAsset('macos-arm64', 727_056, '548ea629c0439c44d8fdae413af509aa26e1ede9fc579fd9bdd731ef7d918aa9'),
    },
  },
  herdr: {
    label: 'Herdr',
    version: HERDR,
    license: 'Apache-2.0',
    assets: {
      'linux-x64': herdrAsset('linux-x86_64', 30_285_672, '14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d'),
      'linux-arm64': herdrAsset('linux-aarch64', 27_900_752, '17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c'),
      'darwin-x64': herdrAsset('macos-x86_64', 24_367_600, '5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369'),
      'darwin-arm64': herdrAsset('macos-aarch64', 22_536_176, 'fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2'),
      'win32-x64': windowsHerdrAsset(10_037_141, 'd2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf'),
    },
  },
  gh: {
    label: 'GitHub CLI',
    version: GH,
    license: 'MIT',
    assets: {
      'linux-x64': ghAsset('linux_amd64', 'tar.gz', 15_257_291, '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e'),
      'linux-arm64': ghAsset('linux_arm64', 'tar.gz', 13_866_349, '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02'),
      'darwin-x64': ghAsset('macOS_amd64', 'zip', 15_944_025, '6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4'),
      'darwin-arm64': ghAsset('macOS_arm64', 'zip', 14_320_655, '1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509'),
      'win32-x64': windowsGhAsset(15_420_133, 'fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7'),
    },
  },
  glab: {
    label: 'GitLab CLI',
    version: GLAB,
    license: 'MIT',
    assets: {
      'linux-x64': glabAsset('linux_amd64', 21_869_349, '0147da1669cc0833533cc31d444294a9cac14577637eb181a327383c7a063893'),
      'linux-arm64': glabAsset('linux_arm64', 19_997_855, '0ecd71faac5a744fbf0abd35224d2bda3a008f6211effd7190020c1f461d0e5e'),
      'darwin-x64': glabAsset('darwin_amd64', 22_674_076, 'd8b08fddac6a0e5b64af8a850fdc48bf02c770eb5ab2a1bbaea35e4b55735fb4'),
      'darwin-arm64': glabAsset('darwin_arm64', 20_764_154, 'e2329708f9879a893ade8c74f77c5ad016f3699d8a10832d6d2cfe368c276a01'),
    },
  },
  mkcert: {
    label: 'mkcert',
    version: MKCERT,
    license: 'BSD-3-Clause',
    assets: {
      'linux-x64': mkcertAsset('linux-amd64', 4_788_866, '6d31c65b03972c6dc4a14ab429f2928300518b26503f58723e532d1b0a3bbb52'),
      'linux-arm64': mkcertAsset('linux-arm64', 4_633_188, 'b98f2cc69fd9147fe4d405d859c57504571adec0d3611c3eefd04107c7ac00d0'),
      'darwin-x64': mkcertAsset('darwin-amd64', 5_303_728, 'a32dfab51f1845d51e810db8e47dcf0e6b51ae3422426514bf5a2b8302e97d4e'),
      'darwin-arm64': mkcertAsset('darwin-arm64', 5_174_450, 'c8af0df44bce04359794dad8ea28d750437411d632748049d08644ffb66a60c6'),
    },
  },
  ttyd: {
    label: 'ttyd',
    version: TTYD,
    license: 'MIT',
    // The project publishes no macOS build, and nothing in Overdeck starts ttyd.
    assets: {
      'linux-x64': ttydAsset('x86_64', 1_362_040, '8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55'),
      'linux-arm64': ttydAsset('aarch64', 1_370_112, 'b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165'),
    },
  },
  cliproxy: {
    label: 'CLIProxyAPI',
    version: CLIPROXY,
    license: 'MIT',
    assets: {
      'linux-x64': cliproxyAsset('linux_amd64', 25_889_146, '4f97e0b0ca8c1cb9f143d08e7e9708e89b8275b311274ec05f10d78bd3f126b7'),
      'linux-arm64': cliproxyAsset('linux_aarch64', 23_309_960, '71e796e0dad314523d07709e4aee970e471bb64ad352c9377c617652fb76f3ce'),
      'darwin-x64': cliproxyAsset('darwin_amd64', 25_841_121, '0f225d9c93e7790bcfac434f49fa9bd091c53c699ff6e373bb41d7192cc04c2a'),
      'darwin-arm64': cliproxyAsset('darwin_aarch64', 23_836_464, '7e6bb4a0342c96f309cd740471d5d91632b3c92144fa71d7e95a76dd3b4e6f5a'),
      'win32-x64': windowsCliproxyAsset(26_161_733, '2abb04e065b2c399b3610a6bc19e155589dd704d6d8ea63c129917d8ebd08ca9'),
    },
  },
  agy: {
    label: 'Antigravity',
    version: AGY,
    license: 'Google Terms of Service',
    assets: {
      'linux-x64': agyAsset('linux_x64', 'tar.gz', 134_345_772, '5b977614001ccb9463753b89073c78ad2a38cb1f28f411512f9f1764e8d7f597'),
      'linux-arm64': agyAsset('linux_arm64', 'tar.gz', 123_202_706, '64e6b4a11b351e6b9a7bdd17763671cc0ed1bb49a439c2d0395d6057981b1200'),
      'darwin-x64': agyAsset('mac_x64', 'tar.gz', 123_151_297, 'b3849ce9db530a0191da8c5ff6c4a4c58e2a31bb1fe3631dba3af107ac4c8dd5'),
      'darwin-arm64': agyAsset('mac_arm64', 'tar.gz', 114_588_436, 'b73ec87ea168deea833c903494dfb0db6b5cbf8c0611f9525ccaabd604d801b8'),
      'win32-x64': agyAsset('windows_x64', 'zip', 114_195_538, 'e2b0df191173af0652a2afe3e7007a5c191b1099f50161a0f724c10c0f40663c'),
    },
  },
  ollama: {
    label: 'Ollama',
    version: OLLAMA,
    license: 'MIT',
    // The first release with the Anthropic Messages API: `MIN_OLLAMA_VERSION` in `ollama.ts`.
    minVersion: '0.14.0',
    assets: {
      'linux-x64': ollamaAsset('linux-amd64.tar.zst', 'tar.zst', 'bin/ollama', 1_757_318_934, 'af4d3fd9162092b20626fcf1c28903d45fffe4b32a58a10343121467122a802d'),
      'linux-arm64': ollamaAsset('linux-arm64.tar.zst', 'tar.zst', 'bin/ollama', 1_822_722_683, '9be76f2e6c315b9d60b4a4bdcf6620e91bb742ab238f0daffb71a4c8e110aaaa'),
      'darwin-x64': macOllamaAsset,
      'darwin-arm64': macOllamaAsset,
      'win32-x64': ollamaAsset('windows-amd64.zip', 'zip', 'ollama.exe', 1_812_044_673, '29af00634c3e9122d0c48bc4973b96b5a1fd62ce359b0a25043c36c522bfc891'),
    },
  },
};

/** The pinned asset for `platform-arch`, or null when the tool has no build for it. */
export function managedToolAsset(
  spec: ManagedToolSpec,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ManagedToolAsset | null {
  return (spec.assets as Record<string, ManagedToolAsset | undefined>)[`${platform}-${arch}`] ?? null;
}
