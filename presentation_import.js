// Turns slide decks the browser can't read itself into PDFs, which the Slides page then
// renders to images with pdf.js. Two sources:
//
//   * PowerPoint / Keynote / OpenDocument files, converted by whatever office app this
//     machine has: LibreOffice (headless, any OS), Keynote on macOS, PowerPoint on Windows.
//   * Google Slides links, downloaded through Google's own "export as PDF" URL. That is what
//     removes the old "how many slides does this deck have?" question: the PDF knows.

import { execFile as defaultExecFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';

export const CONVERTIBLE_EXTENSIONS = new Set(['ppt', 'pptx', 'pps', 'ppsx', 'pptm', 'key', 'odp']);
export const MAX_IMPORT_BYTES = 300 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 3 * 60 * 1000;
const GOOGLE_TIMEOUT_MS = 90 * 1000;

const SOFFICE_CANDIDATES = [
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    '/opt/homebrew/bin/soffice',
    '/usr/local/bin/soffice',
    '/usr/bin/soffice',
    '/usr/bin/libreoffice',
    '/snap/bin/libreoffice',
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'
];

const KEYNOTE_APP = '/Applications/Keynote.app';

export class ImportError extends Error {
    constructor(message, status = 422) {
        super(message);
        this.status = status;
    }
}

const exists = async (p) => {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
};

const run = (execFile, file, args, options = {}) => new Promise((resolve, reject) => {
    execFile(file, args, { timeout: CONVERT_TIMEOUT_MS, windowsHide: true, ...options }, (err, stdout, stderr) => {
        if (err) {
            err.stderr = String(stderr || '');
            reject(err);
            return;
        }
        resolve(String(stdout || ''));
    });
});

async function findSoffice() {
    for (const candidate of SOFFICE_CANDIDATES) {
        if (await exists(candidate)) return candidate;
    }
    return null;
}

// Each converter writes <workDir>/out.pdf or throws.
async function convertWithLibreOffice(execFile, soffice, inputPath, workDir) {
    // A private profile, so a LibreOffice window the operator already has open neither
    // blocks this run nor gets its settings touched by it.
    const profile = `file://${path.join(workDir, 'lo-profile').replace(/\\/g, '/')}`;
    await run(execFile, soffice, [
        `-env:UserInstallation=${profile}`,
        '--headless', '--norestore', '--nolockcheck',
        '--convert-to', 'pdf',
        '--outdir', workDir,
        inputPath
    ]);
    const produced = path.join(workDir, `${path.parse(inputPath).name}.pdf`);
    await fs.rename(produced, path.join(workDir, 'out.pdf'));
}

// Opens, exports and closes the deck. Launching and quitting Keynote happen outside this
// script (see convertWithKeynote), so it only ever talks to a Keynote that is ready.
const KEYNOTE_EXPORT_SCRIPT = `
on run argv
    set inFile to POSIX file (item 1 of argv)
    set outFile to POSIX file (item 2 of argv)
    tell application "Keynote"
        set theDoc to open inFile
        export theDoc to outFile as PDF
        close theDoc saving no
    end tell
end run`;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Apple Event errors a starting (or just-launched) Keynote gives before it can take commands:
// "Application isn't running" (-600), "Connection is invalid" (-609), timeouts (-1712).
const isKeynoteStartupError = (err) => /\((-600|-609|-1712)\)/.test(err?.stderr || err?.message || '');

async function isKeynoteRunning(execFile) {
    try {
        return (await run(execFile, 'osascript', ['-e', 'application "Keynote" is running'], { timeout: 10000 })).trim() === 'true';
    } catch {
        return false;
    }
}

// Launching Keynote returns long before it will answer Apple Events, and a command sent in
// that gap fails. Wait until it actually answers one, rather than guessing a delay.
async function waitForKeynote(execFile, { timeoutMs = 90000, pollMs = 1000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            await run(execFile, 'osascript', ['-e', 'tell application "Keynote" to count documents'], { timeout: 15000 });
            return;
        } catch (err) {
            if (Date.now() >= deadline) throw err;
            // Asking Keynote by name does not reliably launch it, and a Keynote that was still
            // closing from a previous import just vanishes — so (re)open it whenever it's gone.
            if (!(await isKeynoteRunning(execFile))) {
                await run(execFile, 'open', ['-g', '-a', 'Keynote'], { timeout: 30000 }).catch(() => {});
            }
            await sleep(pollMs);
        }
    }
}

export async function convertWithKeynote(execFile, inputPath, workDir, { pollMs = 1000, retryDelayMs = 2000 } = {}) {
    const wasRunning = await isKeynoteRunning(execFile);
    try {
        if (!wasRunning) {
            // -g keeps it in the background so it doesn't take focus from the operator.
            await run(execFile, 'open', ['-g', '-a', 'Keynote'], { timeout: 30000 });
        }
        await waitForKeynote(execFile, { pollMs });

        const args = ['-e', KEYNOTE_EXPORT_SCRIPT, inputPath, path.join(workDir, 'out.pdf')];
        for (let attempt = 0; ; attempt++) {
            try {
                await run(execFile, 'osascript', args);
                return;
            } catch (err) {
                if (!isKeynoteStartupError(err) || attempt >= 2) throw err;
                await sleep(retryDelayMs);
                await waitForKeynote(execFile, { pollMs });
            }
        }
    } finally {
        // Leave Keynote as we found it: quit it only if this conversion started it.
        if (!wasRunning) {
            await run(execFile, 'osascript', ['-e', 'tell application "Keynote" to quit'], { timeout: 15000 }).catch(() => {});
        }
    }
}

const POWERPOINT_SCRIPT = `
param([string]$In, [string]$Out)
$ErrorActionPreference = 'Stop'
$app = New-Object -ComObject PowerPoint.Application
$deck = $app.Presentations.Open($In, $true, $false, $false)
try { $deck.SaveAs($Out, 32) } finally { $deck.Close() }
if ($app.Presentations.Count -eq 0) { $app.Quit() }`;

async function convertWithPowerPoint(execFile, inputPath, workDir) {
    const scriptPath = path.join(workDir, 'convert.ps1');
    await fs.writeFile(scriptPath, POWERPOINT_SCRIPT, 'utf8');
    await run(execFile, 'powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath, '-In', inputPath, '-Out', path.join(workDir, 'out.pdf')
    ]);
}

// The converters worth trying on this machine, best first.
async function availableConverters(platform) {
    const list = [];
    const soffice = await findSoffice();
    if (platform === 'win32') list.push({ name: 'PowerPoint', run: convertWithPowerPoint });
    if (soffice) list.push({ name: 'LibreOffice', run: (execFile, input, dir) => convertWithLibreOffice(execFile, soffice, input, dir) });
    if (platform === 'darwin' && await exists(KEYNOTE_APP)) list.push({ name: 'Keynote', run: convertWithKeynote });
    return list;
}

function noConverterMessage(platform) {
    if (platform === 'darwin') return 'This Mac can’t convert PowerPoint files: install Keynote (free from the App Store) or LibreOffice, or save the deck as a PDF and import that.';
    if (platform === 'win32') return 'This PC can’t convert PowerPoint files: install Microsoft PowerPoint or LibreOffice, or save the deck as a PDF and import that.';
    return 'This computer can’t convert PowerPoint files: install LibreOffice, or save the deck as a PDF and import that.';
}

// Converts a presentation file's bytes to PDF bytes.
// Reads one file out of a .pptx (a zip) without a zip dependency: find the entry in the
// central directory, then inflate its data. Returns null if anything doesn't line up.
function readZipEntry(buffer, wantedName, maxBytes = 5 * 1024 * 1024) {
    try {
        const EOCD = 0x06054b50;
        let eocd = -1;
        for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i--) {
            if (buffer.readUInt32LE(i) === EOCD) { eocd = i; break; }
        }
        if (eocd < 0) return null;
        const entries = buffer.readUInt16LE(eocd + 10);
        let ptr = buffer.readUInt32LE(eocd + 16);
        for (let n = 0; n < entries && ptr + 46 <= buffer.length; n++) {
            if (buffer.readUInt32LE(ptr) !== 0x02014b50) return null;
            const method = buffer.readUInt16LE(ptr + 10);
            const compSize = buffer.readUInt32LE(ptr + 20);
            const nameLen = buffer.readUInt16LE(ptr + 28);
            const extraLen = buffer.readUInt16LE(ptr + 30);
            const commentLen = buffer.readUInt16LE(ptr + 32);
            const localOffset = buffer.readUInt32LE(ptr + 42);
            const name = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);
            if (name === wantedName) {
                if (compSize > maxBytes) return null;
                const localNameLen = buffer.readUInt16LE(localOffset + 26);
                const localExtraLen = buffer.readUInt16LE(localOffset + 28);
                const start = localOffset + 30 + localNameLen + localExtraLen;
                const data = buffer.subarray(start, start + compSize);
                if (method === 0) return data;
                if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: maxBytes });
                return null;
            }
            ptr += 46 + nameLen + extraLen + commentLen;
        }
    } catch {
        // Not a readable zip — treat as unknown.
    }
    return null;
}

// Google Slides names every shape it exports "Google Shape;<n>;<page>"; PowerPoint and Keynote
// never do. Used to suggest importing from the Google link instead, which keeps exact fonts.
export function detectPresentationSource(buffer, fileName = '') {
    if (!/\.pptx$/i.test(fileName)) return '';
    const slide = readZipEntry(buffer, 'ppt/slides/slide1.xml');
    return slide && slide.toString('utf8').includes('Google Shape;') ? 'google-slides' : '';
}

export async function convertPresentationToPdf(buffer, fileName, {
    platform = process.platform,
    execFile = defaultExecFile,
    converters = null
} = {}) {
    const ext = String(path.extname(fileName || '')).slice(1).toLowerCase();
    if (!CONVERTIBLE_EXTENSIONS.has(ext)) {
        throw new ImportError('Only PowerPoint (.pptx, .ppt), Keynote (.key) or OpenDocument (.odp) files can be converted.', 400);
    }
    if (!buffer?.length) throw new ImportError('That file is empty.', 400);

    const candidates = converters || await availableConverters(platform);
    if (!candidates.length) throw new ImportError(noConverterMessage(platform), 501);

    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-slides-'));
    // A fixed, plain file name: converters behave best without spaces or unicode in paths.
    const inputPath = path.join(workDir, `deck-${crypto.randomBytes(4).toString('hex')}.${ext}`);
    const failures = [];
    try {
        await fs.writeFile(inputPath, buffer);
        for (const converter of candidates) {
            try {
                await converter.run(execFile, inputPath, workDir);
                const pdf = await fs.readFile(path.join(workDir, 'out.pdf'));
                if (pdf.length) return { pdf, converter: converter.name, source: detectPresentationSource(buffer, fileName) };
            } catch (err) {
                failures.push(`${converter.name}: ${(err.stderr || err.message || '').trim().split('\n').pop()}`);
            }
        }
    } finally {
        fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    console.error('Presentation conversion failed:', failures.join(' | '));
    const tried = candidates.map(c => c.name).join(' and ');
    throw new ImportError(`${tried} couldn’t convert this file. Open it, save it as a PDF, and import the PDF instead.`, 422);
}

// Pulls the deck id out of any Google Slides link: edit, present, embed, published (/d/e/…)
// or a pasted <iframe> snippet. Returns '' when the link isn't a Google Slides deck.
export function googleSlidesIdFromUrl(raw = '') {
    let text = String(raw).trim();
    const iframeSrc = text.match(/src=["']([^"']+)["']/);
    if (iframeSrc) text = iframeSrc[1];
    if (!/docs\.google\.com\/presentation\//.test(text)) return '';
    const published = text.match(/\/presentation\/d\/e\/([\w-]+)/);
    if (published) return `e/${published[1]}`;
    const normal = text.match(/\/presentation\/d\/([\w-]+)/);
    return normal ? normal[1] : '';
}

const GOOGLE_ID = /^(e\/)?[\w-]{10,200}$/;
const GOOGLE_HOSTS = ['docs.google.com', 'googleusercontent.com'];

const isGoogleHost = (url) => {
    try {
        const { protocol, hostname } = new URL(url);
        return protocol === 'https:' && GOOGLE_HOSTS.some(h => hostname === h || hostname.endsWith(`.${h}`));
    } catch {
        return false;
    }
};

const SHARING_HINT = 'In Google Slides, click Share and set General access to “Anyone with the link”, then try again.';

// Downloads a Google Slides deck as a PDF. Redirects are followed by hand so every hop can be
// checked: this must never become a way to fetch arbitrary addresses on the venue network.
export async function fetchGoogleSlidesPdf(deckId, { fetchImpl = fetch } = {}) {
    if (!GOOGLE_ID.test(String(deckId || ''))) throw new ImportError('That doesn’t look like a Google Slides link.', 400);

    let url = deckId.startsWith('e/')
        ? `https://docs.google.com/presentation/d/${deckId}/pub?output=pdf`
        : `https://docs.google.com/presentation/d/${deckId}/export/pdf`;

    const signal = AbortSignal.timeout(GOOGLE_TIMEOUT_MS);
    let response;
    for (let hop = 0; hop <= 6; hop++) {
        if (!isGoogleHost(url)) throw new ImportError('Google redirected the download somewhere unexpected.', 502);
        try {
            response = await fetchImpl(url, {
                redirect: 'manual',
                signal,
                headers: { 'User-Agent': 'Broadcast Controller/1.0', Accept: 'application/pdf,*/*' }
            });
        } catch (err) {
            if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new ImportError('Google Slides took too long to respond. Try again.', 504);
            throw new ImportError('Couldn’t reach Google Slides. Check the internet connection.', 502);
        }
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get('location');
        response.body?.cancel?.().catch(() => {});
        if (!location) throw new ImportError('Google Slides answered with an empty redirect.', 502);
        const next = new URL(location, url).toString();
        // Google bounces private decks to its sign-in page.
        if (/accounts\.google\.com|ServiceLogin/.test(next)) throw new ImportError(`That deck is private. ${SHARING_HINT}`, 403);
        url = next;
    }

    if (response.status === 404) throw new ImportError('Google Slides couldn’t find that deck. Check the link.', 404);
    if (response.status === 401 || response.status === 403) throw new ImportError(`That deck is private. ${SHARING_HINT}`, 403);
    if (!response.ok) throw new ImportError(`Google Slides returned an error (${response.status}). Try again.`, 502);

    const type = response.headers.get('content-type') || '';
    if (!type.includes('application/pdf')) {
        response.body?.cancel?.().catch(() => {});
        throw new ImportError(`Google didn’t send the slides. ${SHARING_HINT}`, 403);
    }
    const declared = Number(response.headers.get('content-length'));
    if (declared > MAX_IMPORT_BYTES) throw new ImportError('That deck is too large to import.', 413);

    const pdf = Buffer.from(await response.arrayBuffer());
    if (pdf.length > MAX_IMPORT_BYTES) throw new ImportError('That deck is too large to import.', 413);
    return pdf;
}
