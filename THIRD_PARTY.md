# Third-party notices

Keep the [license](LICENSE) and [NOTICE](NOTICE) with the source archive. The reference revision is [Playwright 1.66.1](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Its [Apache license](tools/PLAYWRIGHT-LICENSE) and [upstream notice](tools/PLAYWRIGHT-NOTICE) include attribution for earlier work.

| Included material | Origin and changes |
| --- | --- |
| [In-page script](injected.blood) | [Generator](tools/browser-dom.mjs) extracts the pinned Playwright injected script from the locked core package and wraps it as a Blood string. Apache-2.0. |
| [Android key names](client/android-ui.js) | Key code mapping from Playwright’s Android dispatcher, adapted for the emulator client. Apache-2.0. |
| [Device descriptors](client/third_party/device-descriptors.js) | [Generator](tools/device-descriptors.mjs) converts the upstream JSON table to an ES module. Apache-2.0. |
| [Video encoder input](client/video.js) | Port of the ffmpeg arguments, frame timing and Matroska header from Playwright's videoRecorder.ts, screencast.ts and ebml.ts. Apache-2.0. |
| [Client certificate proxy](client/client-certificates.js) | Based on the design and error pages of Playwright's socksClientCertificatesInterceptor.ts. Apache-2.0. |
| [Terminal reporters](client/report-terminal.mjs) | Port of Playwright's base, list, line, dot, GitHub and failures reporters. Apache-2.0. |
| [Pixel comparison](client/third_party/pixelmatch.js) | Playwright's copy of pixelmatch with an ES module export. Retain the Mapbox copyright and ISC license at the top of the file. |
| [Perceptual comparison](client/third_party/ssim-cie94.js) | Port of Playwright's SSIM and CIE94 image comparison to one ES module. Apache-2.0. |

The HTML reporter and local trace viewer load the static HTML, CSS, JavaScript,
fonts and images from the locked Playwright core package at runtime. Generated
reports may include these assets. Retain the package license and third-party
notices when redistributing them.

The source archive excludes the Blood compiler, installed npm packages, browsers and reference checkout. For a binary distribution, review the linked Blood runtime and its [upstream license and notices](https://github.com/anomalyco/blood/tree/v0.0.24) separately. Recheck all dependencies before bundling any additional software.
