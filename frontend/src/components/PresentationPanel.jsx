import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronsLeft,
    ChevronsRight,
    FileText,
    Grid,
    Images,
    List,
    LoaderCircle,
    MoreHorizontal,
    Palette,
    Pencil,
    Plus,
    Presentation,
    RefreshCw,
    Search,
    Trash2,
    Upload,
    X
} from 'lucide-react';
import { deferUntilIdle, readLocalStorageArraySafe, useDebouncedLocalStorageEffect } from '../utils/performance';
import { EMPTY_PRESENTATION, getDeckType, isCanvaUrl, normalizeCanvaUrl, parseSourceUrl, resolveDeckUrl, slideImageUrl } from '../utils/presentation';
import { deleteDeckImages, getDeckImages, putDeckImages } from '../utils/deckStore';
import { authFetch } from '../auth.js';
import LazyMount from './LazyMount';

const LIBRARY_KEY = 'bc_pres_library_v1';
const VIEW_KEY = 'bc_pres_view_v1';
const THUMB_MAX_WIDTH = 320;
const COVER_MAX_WIDTH = 240;

const CONVERTIBLE_EXTENSIONS = ['ppt', 'pptx', 'pps', 'ppsx', 'pptm', 'key', 'odp'];
const FILE_ACCEPT = ['.pdf', ...CONVERTIBLE_EXTENSIONS.map(ext => `.${ext}`), 'image/*'].join(',');

const fileExt = (name = '') => (name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
const baseName = (name = '') => name.replace(/\.[^.]+$/, '').trim();
const newId = () => Math.random().toString(36).slice(2, 11);
const slideCountLabel = (n) => `${n} slide${Number(n) === 1 ? '' : 's'}`;

// Older builds saved Google Slides / Canva decks as live links instead of imported slides.
const isLiveLinkDeck = (item) => item.mode !== 'images' && item.type !== 'Image Deck' && Boolean(item.url);

const deckLabel = (item) => {
    const type = getDeckType(item);
    if (type === 'Image Deck') return 'PDF / Images';
    if (isLiveLinkDeck(item)) return `${type} (live link)`;
    return type;
};

const deckIcon = (type) => {
    if (type === 'Images') return Images;
    if (type === 'PDF' || type === 'Image Deck') return FileText;
    if (type === 'Canva') return Palette;
    return Presentation;
};

const typeForFile = (ext) => {
    if (ext === 'pdf') return 'PDF';
    if (ext === 'key') return 'Keynote';
    if (ext === 'odp') return 'OpenDocument';
    return 'PowerPoint';
};

// ---- Image helpers (pure) ----

const imageToCanvas = (img) => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);
    return canvas;
};

// Downscaled JPEG for slide grids and the remote's "All Slides" sheet, made once at import so
// a 40-slide deck doesn't pull ~12MB of full slides to draw small tiles.
const canvasThumbnail = (sourceCanvas, maxWidth = THUMB_MAX_WIDTH) => {
    if (sourceCanvas.width <= maxWidth) return sourceCanvas.toDataURL('image/jpeg', 0.7);
    const scale = maxWidth / sourceCanvas.width;
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = maxWidth;
    thumbCanvas.height = Math.round(sourceCanvas.height * scale);
    thumbCanvas.getContext('2d').drawImage(sourceCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
    return thumbCanvas.toDataURL('image/jpeg', 0.6);
};

const imageThumbnail = (dataUrl, maxWidth = THUMB_MAX_WIDTH) => new Promise((resolve) => {
    if (!dataUrl) {
        resolve('');
        return;
    }
    const img = new Image();
    img.onload = () => {
        try {
            resolve(canvasThumbnail(imageToCanvas(img), maxWidth));
        } catch {
            resolve(dataUrl);
        }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
});

const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (evt) => resolve(evt.target.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
});

const errorFromResponse = async (response, fallback) => {
    const data = await response.json().catch(() => ({}));
    return new Error(data.error || fallback);
};

export default function PresentationPanel({ socket, isActive }) {
    const [presState, setPresState] = useState(EMPTY_PRESENTATION);
    const [library, setLibrary] = useState([]);
    const [search, setSearch] = useState('');
    const [viewMode, setViewMode] = useState(() => {
        try { return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
    });
    const [notice, setNotice] = useState(null); // { tone: 'error' | 'info', text }

    // The one deck folded open for browsing. Opening a deck never touches the output.
    const [openId, setOpenId] = useState(null);
    const [openThumbs, setOpenThumbs] = useState({ id: null, thumbs: [] });

    const [addMenuOpen, setAddMenuOpen] = useState(false);
    const [moreMenuOpen, setMoreMenuOpen] = useState(false);
    const [googleOpen, setGoogleOpen] = useState(false);
    const [googleUrl, setGoogleUrl] = useState('');
    const [googleError, setGoogleError] = useState('');

    const [importing, setImporting] = useState('');
    const [isDropActive, setIsDropActive] = useState(false);
    const [renamingId, setRenamingId] = useState(null);
    const [renameValue, setRenameValue] = useState('');

    // "Edit slides": reorder / remove slides of the open deck.
    const [editSlides, setEditSlides] = useState(null);
    const [draggedEditIdx, setDraggedEditIdx] = useState(null);

    const fileInputRef = useRef(null);
    const addMenuRef = useRef(null);
    const moreMenuRef = useRef(null);
    const liveTileRef = useRef(null);
    const libraryRef = useRef(library);
    libraryRef.current = library;

    // The live controls render into the slot under the Live Preview (see App.jsx), where
    // Media's controls go, so the buttons sit next to the picture they change.
    const [dockEl, setDockEl] = useState(null);
    useEffect(() => { setDockEl(document.getElementById('bc-media-dock')); }, []);

    useEffect(() => {
        try { localStorage.setItem(VIEW_KEY, viewMode); } catch { /* storage unavailable */ }
    }, [viewMode]);

    const isImporting = Boolean(importing);

    // ---------------------------------------------------------------- library storage

    // Slide images live in IndexedDB (see utils/deckStore); localStorage holds metadata only.
    // Libraries saved by older builds still have images inline, so move them across on load.
    useEffect(() => deferUntilIdle(() => {
        const saved = readLocalStorageArraySafe(LIBRARY_KEY);
        setLibrary(saved);

        const inline = saved.filter(item => Array.isArray(item.images) && item.images.length);
        if (inline.length === 0) return;

        Promise.all(inline.map(item =>
            putDeckImages(item.id, { images: item.images, thumbs: item.thumbs || [] })
        ))
            .then(() => {
                setLibrary(current => current.map(({ images: _i, thumbs: _t, ...rest }) => rest));
            })
            .catch(err => console.error('Could not migrate saved decks to the deck store:', err));
    }), []);

    // Decks saved before covers existed get one made from their first slide, once.
    const coverPassDone = useRef(false);
    useEffect(() => {
        if (coverPassDone.current || library.length === 0) return;
        const missing = library.filter(item => !item.cover && !isLiveLinkDeck(item) && !item.images);
        coverPassDone.current = true;
        if (!missing.length) return;
        (async () => {
            const covers = {};
            for (const item of missing) {
                const stored = await getDeckImages(item.id);
                const first = stored.thumbs[0] || stored.images[0];
                if (first) covers[item.id] = await imageThumbnail(first, COVER_MAX_WIDTH);
            }
            if (Object.keys(covers).length) {
                setLibrary(current => current.map(i => covers[i.id] ? { ...i, cover: covers[i.id] } : i));
            }
        })();
    }, [library]);

    useDebouncedLocalStorageEffect(LIBRARY_KEY, library);

    // Publish the library so remotes (the slides remote) can list it — without images or covers.
    useEffect(() => {
        if (!socket) return;
        const publish = () => {
            const lightweight = library.map(({ images: _images, thumbs: _thumbs, cover: _cover, ...rest }) => rest);
            socket.emit('pres_library_update', lightweight);
        };
        publish();
        socket.on('connect', publish);
        return () => socket.off('connect', publish);
    }, [socket, library]);

    // Writes synchronously too, so a full quota is reported now instead of a deck vanishing later.
    const persistLibrarySafe = (newLib) => {
        try {
            localStorage.setItem(LIBRARY_KEY, JSON.stringify(newLib));
            return true;
        } catch (err) {
            console.error('Failed to persist presentation library:', err);
            return false;
        }
    };

    // Names identify the on-air deck across controllers, so keep them unique.
    const uniqueName = (wanted, ignoreId = null) => {
        const base = (wanted || 'Untitled deck').trim().slice(0, 120) || 'Untitled deck';
        const taken = new Set(libraryRef.current.filter(i => i.id !== ignoreId).map(i => i.name?.trim().toLowerCase()));
        if (!taken.has(base.toLowerCase())) return base;
        for (let n = 2; ; n++) {
            const candidate = `${base} (${n})`;
            if (!taken.has(candidate.toLowerCase())) return candidate;
        }
    };

    // ---------------------------------------------------------------- deck state

    // Emits a *deck change*. Navigation and show/hide go through pres_goto / pres_set_showing,
    // so pres_update only fires when the deck itself changes (the server's deck id depends on it).
    const emitState = useCallback((newState) => {
        if (!socket) return;
        socket.emit('pres_update', newState);
    }, [socket]);

    const applyDeck = useCallback((nextState) => {
        setPresState(nextState);
        emitState(nextState);
    }, [emitState]);

    useEffect(() => {
        if (!socket) return;
        const handlePresentationUpdate = (state) => {
            if (!state) return;
            setPresState({ ...EMPTY_PRESENTATION, ...state });
        };
        const handleRejected = (payload) => setNotice({ tone: 'error', text: payload?.error || 'The deck could not be loaded.' });
        socket.on('pres_update', handlePresentationUpdate);
        socket.on('pres_update_rejected', handleRejected);
        return () => {
            socket.off('pres_update', handlePresentationUpdate);
            socket.off('pres_update_rejected', handleRejected);
        };
    }, [socket]);

    const hasSlides = presState.mode !== 'none' && presState.totalSlides > 0;
    const isLive = hasSlides && presState.showing;
    const liveItem = hasSlides && presState.title ? library.find(i => i.name === presState.title) : null;
    const liveDeckName = presState.title || (presState.mode === 'images' ? 'Imported slides' : presState.isCanva ? 'Canva' : 'Google Slides');
    const atFirst = presState.currentIdx <= 0;
    const atLast = presState.currentIdx >= presState.totalSlides - 1;
    const openItem = openId ? library.find(i => i.id === openId) || null : null;

    const imageDeckState = (images, thumbs, title, extra = {}) => ({
        ...EMPTY_PRESENTATION,
        images,
        thumbs,
        mode: 'images',
        currentIdx: 0,
        totalSlides: images.length,
        title,
        ...extra
    });

    // The open deck's slide pictures come from local storage, never from the output — that is
    // what lets the operator look through deck B while deck A stays on air untouched.
    useEffect(() => {
        if (!openItem || isLiveLinkDeck(openItem)) return undefined;
        let cancelled = false;
        getDeckImages(openItem.id).then(stored => {
            if (cancelled) return;
            const thumbs = stored.images.map((src, i) => stored.thumbs[i] || src);
            setOpenThumbs({ id: openItem.id, thumbs });
        });
        return () => { cancelled = true; };
        // totalSlides is in the deps so an edit or a Google update refreshes the tiles.
    }, [openItem?.id, openItem?.totalSlides]); // eslint-disable-line react-hooks/exhaustive-deps

    const toggleOpen = (item) => {
        setEditSlides(null);
        setOpenId(current => (current === item.id ? null : item.id));
    };

    // ---------------------------------------------------------------- going on air

    // Clicking a slide is the only way onto air. If it belongs to the deck that's already up,
    // this is a cut within it; otherwise that deck replaces the current one at this slide.
    // Set while a click is swapping in another deck (reading its slides takes a moment), so an
    // arrow-key press in that gap can't move the outgoing deck instead.
    const switchingRef = useRef(false);

    const takeSlide = async (item, index) => {
        if (!socket) return;
        setNotice(null);
        if (liveItem?.id !== item.id) {
            switchingRef.current = true;
            try {
                await switchToDeck(item, index);
            } finally {
                switchingRef.current = false;
            }
            return;
        }

        setPresState(prev => ({ ...prev, currentIdx: index, showing: true }));
        if (index !== presState.currentIdx) socket.emit('pres_goto', { index });
        if (!presState.showing) socket.emit('pres_set_showing', true);
    };

    const switchToDeck = async (item, index) => {
        if (isLiveLinkDeck(item)) {
            const resolved = await resolveDeckUrl(item.url);
            const parsed = resolved.error ? { error: resolved.error } : parseSourceUrl(isCanvaUrl(resolved.url) ? normalizeCanvaUrl(resolved.url) : resolved.url, item.totalSlides);
            if (!parsed || parsed.error) {
                setNotice({ tone: 'error', text: parsed?.error || 'That link could not be loaded.' });
                return;
            }
            applyDeck({ ...parsed.state, title: item.name, currentIdx: parsed.state.isCanva ? 0 : index, showing: true });
            return;
        }

        const stored = item.images?.length ? { images: item.images, thumbs: item.thumbs || [] } : await getDeckImages(item.id);
        if (!stored.images.length) {
            setNotice({ tone: 'error', text: `“${item.name}” has no saved slides. Import the file again.` });
            return;
        }
        applyDeck(imageDeckState(stored.images, stored.thumbs, item.name, {
            currentIdx: Math.min(index, stored.images.length - 1),
            showing: true
        }));
    };

    // A paired remote picked a deck; the slides only exist here, so load it on its behalf.
    // The remote has its own show/hide button, so this loads without going on air.
    const loadForRemoteRef = useRef(null);
    loadForRemoteRef.current = async (item) => {
        if (isLiveLinkDeck(item)) {
            const resolved = await resolveDeckUrl(item.url);
            const parsed = resolved.error ? null : parseSourceUrl(isCanvaUrl(resolved.url) ? normalizeCanvaUrl(resolved.url) : resolved.url, item.totalSlides);
            if (parsed?.state) applyDeck({ ...parsed.state, title: item.name });
            return;
        }
        const stored = await getDeckImages(item.id);
        if (stored.images.length) applyDeck(imageDeckState(stored.images, stored.thumbs, item.name));
    };
    useEffect(() => {
        if (!socket) return;
        const handle = (payload) => {
            const item = libraryRef.current.find(i => i.id === payload?.id);
            if (item) loadForRemoteRef.current(item);
        };
        socket.on('pres_library_load', handle);
        return () => socket.off('pres_library_load', handle);
    }, [socket]);

    // Navigation is server-authoritative: emit an absolute index via pres_goto and let the
    // pres_update echo reconcile. The local write is purely optimistic.
    const navigate = useCallback((direction) => {
        if (!socket || switchingRef.current) return;

        // Canva owns its own slide position — next/prev become a keystroke posted into the
        // embed on the output window; first/last have no equivalent.
        if (presState.isCanva) {
            if (direction === 'next' || direction === 'prev') socket.emit('pres_canva_nav', direction);
            return;
        }

        setPresState(prev => {
            if (prev.totalSlides === 0) return prev;
            let newIdx = prev.currentIdx;
            if (direction === 'next') newIdx += 1;
            else if (direction === 'prev') newIdx -= 1;
            else if (direction === 'first') newIdx = 0;
            else if (direction === 'last') newIdx = prev.totalSlides - 1;
            else return prev;

            newIdx = Math.max(0, Math.min(newIdx, prev.totalSlides - 1));
            if (newIdx === prev.currentIdx) return prev;

            socket.emit('pres_goto', { index: newIdx });
            return { ...prev, currentIdx: newIdx };
        });
    }, [socket, presState.isCanva]);

    // Arrow keys, Space and the clicker always drive the deck that's up, whichever deck is
    // folded open for browsing.
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (!isActive || editSlides) return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const tag = e.target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;

            if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.code === 'Space') {
                e.preventDefault();
                navigate('next');
            } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
                e.preventDefault();
                navigate('prev');
            } else if (e.key === 'Home') {
                e.preventDefault();
                navigate('first');
            } else if (e.key === 'End') {
                e.preventDefault();
                navigate('last');
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isActive, navigate, editSlides]);

    // The only way off air, like Media's Stop & Clear.
    const clearOutput = () => {
        applyDeck(EMPTY_PRESENTATION);
    };

    // Keep the on-air slide's tile in view as the deck advances.
    useEffect(() => {
        if (!isActive || editSlides) return;
        liveTileRef.current?.scrollIntoView({ block: 'nearest' });
    }, [isActive, editSlides, presState.currentIdx, presState.deckId, openId]);

    // ---------------------------------------------------------------- import

    // pdf.js is bundled, not fetched from a CDN (no integrity check in an Electron renderer, and
    // venue rigs are often offline). Loaded lazily to keep ~1MB out of the first bundle.
    //
    // The *legacy* build is required, not optional: the modern pdf.js 6 build calls
    // Math.sumPrecise while unpacking fonts stored inside a PDF, which this app's Electron
    // (Chromium 146) doesn't have. pdf.js then silently drops every embedded font and draws
    // plain sans-serif — wrong fonts and uneven letter spacing on Canva, Google Slides and
    // PowerPoint/Keynote imports. The legacy build carries the polyfills. See
    // tests/pdfjs-build.test.js.
    const pdfjsPromiseRef = useRef(null);
    const loadPdfJs = () => {
        if (!pdfjsPromiseRef.current) {
            pdfjsPromiseRef.current = import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjsLib) => {
                pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
                    'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
                    import.meta.url
                ).toString();
                return pdfjsLib;
            }).catch((err) => {
                pdfjsPromiseRef.current = null;
                throw err;
            });
        }
        return pdfjsPromiseRef.current;
    };

    // PDF bytes → slide images at ~1080p, plus the document's own title if it has one.
    const pdfToSlides = async (data, label) => {
        setImporting(`Opening ${label}…`);
        const pdfjsLib = await loadPdfJs();
        // Built-in stand-ins for fonts a PDF names but doesn't carry (Arial, Helvetica, Times…)
        // and the character maps some fonts need. Copied into the build by vite.config.js;
        // absolute URLs because the worker fetches them.
        const pdfAssets = `${window.location.origin}/pdfjs`;
        const loadingTask = pdfjsLib.getDocument({
            data: new Uint8Array(data),
            standardFontDataUrl: `${pdfAssets}/standard_fonts/`,
            cMapUrl: `${pdfAssets}/cmaps/`,
            cMapPacked: true
        });
        const doc = await loadingTask.promise;
        const meta = await doc.getMetadata().catch(() => null);
        const slides = [];
        for (let i = 1; i <= doc.numPages; i++) {
            setImporting(`Preparing ${label} — slide ${i} of ${doc.numPages}`);
            const page = await doc.getPage(i);
            const base = page.getViewport({ scale: 1 });
            // Aim for 1920px wide: sharp on a 1080p output without bloating storage.
            const viewport = page.getViewport({ scale: Math.min(4, Math.max(1, 1920 / base.width)) });
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(viewport.width);
            canvas.height = Math.round(viewport.height);
            await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
            slides.push({ src: canvas.toDataURL('image/jpeg', 0.85), thumb: canvasThumbnail(canvas) });
            page.cleanup();
        }
        // Frees the worker's copy of the document (PDFDocumentProxy has no destroy in pdf.js 6).
        loadingTask.destroy?.();
        if (!slides.length) throw new Error(`${label} has no slides.`);
        return { slides, title: (meta?.info?.Title || '').trim() };
    };

    const saveDeckToLibrary = async ({ id = newId(), name, type, slides, sourceUrl }) => {
        const images = slides.map(s => s.src);
        const thumbs = slides.map(s => s.thumb || s.src);
        // Images go to IndexedDB; only metadata (plus a small cover) goes to localStorage.
        await putDeckImages(id, { images, thumbs });
        const item = {
            id,
            name,
            type,
            mode: 'images',
            totalSlides: images.length,
            cover: await imageThumbnail(thumbs[0], COVER_MAX_WIDTH),
            addedAt: Date.now(),
            ...(sourceUrl ? { sourceUrl } : {})
        };
        const current = libraryRef.current;
        const exists = current.some(i => i.id === id);
        const newLib = exists
            ? current.map(i => i.id === id ? { ...i, ...item, name: i.name, addedAt: i.addedAt || item.addedAt, url: undefined } : i)
            : [...current, item];
        if (!persistLibrarySafe(newLib)) {
            if (!exists) await deleteDeckImages(id);
            throw new Error('Storage is full — delete an old deck and try again.');
        }
        libraryRef.current = newLib;
        setLibrary(newLib);
        if (openId === id) setOpenThumbs({ id, thumbs });
        return { item: newLib.find(i => i.id === id), images, thumbs };
    };

    // A deck that's on air was changed (edited, or updated from Google): put the new slides up
    // in place, on the same slide number where it still exists, without dropping off air.
    const replaceLiveDeck = (saved) => {
        if (liveItem?.id !== saved.item.id) return;
        applyDeck(imageDeckState(saved.images, saved.thumbs, saved.item.name, {
            currentIdx: Math.min(presState.currentIdx, saved.images.length - 1),
            showing: presState.showing
        }));
    };

    const importFiles = async (fileList) => {
        const files = Array.from(fileList || []);
        if (fileInputRef.current) fileInputRef.current.value = '';
        if (!files.length || isImporting) return;
        setNotice(null);
        setAddMenuOpen(false);

        const documents = files.filter(f => f.type === 'application/pdf' || fileExt(f.name) === 'pdf' || CONVERTIBLE_EXTENSIONS.includes(fileExt(f.name)));
        const images = files.filter(f => f.type.startsWith('image/'));
        const skipped = files.length - documents.length - images.length;

        if (!documents.length && !images.length) {
            setNotice({ tone: 'error', text: 'Those files can’t be used as slides. Import a PowerPoint, Keynote or PDF file, or images.' });
            return;
        }

        const added = [];
        const fromGoogle = [];
        const errors = [];
        try {
            for (const file of documents) {
                const ext = fileExt(file.name);
                const label = `“${file.name}”`;
                try {
                    let pdfData;
                    if (ext === 'pdf') {
                        pdfData = await file.arrayBuffer();
                    } else {
                        setImporting(`Converting ${label}… this can take a minute`);
                        const response = await authFetch(`/api/presentation/convert?name=${encodeURIComponent(file.name)}`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/octet-stream' },
                            body: file
                        });
                        if (!response.ok) throw await errorFromResponse(response, `Couldn’t convert ${file.name}.`);
                        if (response.headers.get('X-BC-Deck-Source') === 'google-slides') fromGoogle.push(file.name);
                        pdfData = await response.arrayBuffer();
                    }
                    const { slides } = await pdfToSlides(pdfData, label);
                    const saved = await saveDeckToLibrary({ name: uniqueName(baseName(file.name)), type: typeForFile(ext), slides });
                    added.push(saved.item.name);
                } catch (err) {
                    console.error(err);
                    errors.push(err.message || `Couldn’t import ${file.name}.`);
                }
            }

            if (images.length) {
                try {
                    const sorted = [...images].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
                    const slides = [];
                    for (let i = 0; i < sorted.length; i++) {
                        setImporting(`Adding image ${i + 1} of ${sorted.length}`);
                        const src = await readFileAsDataUrl(sorted[i]);
                        slides.push({ src, thumb: await imageThumbnail(src) });
                    }
                    const name = sorted.length === 1 ? baseName(sorted[0].name) : `${baseName(sorted[0].name)} + ${sorted.length - 1} more`;
                    const saved = await saveDeckToLibrary({ name: uniqueName(name), type: 'Images', slides });
                    added.push(saved.item.name);
                } catch (err) {
                    console.error(err);
                    errors.push(err.message || 'Couldn’t import those images.');
                }
            }
        } finally {
            setImporting('');
        }

        if (skipped > 0) errors.push(`${skipped} file${skipped === 1 ? ' was' : 's were'} skipped because ${skipped === 1 ? 'it isn’t' : 'they aren’t'} a presentation, PDF or image.`);
        // New decks arrive folded; nothing goes on air.
        // A .pptx downloaded from Google Slides loses Google's fonts on the way through Keynote;
        // the link import renders with Google's own fonts and can be updated later.
        const googleTip = fromGoogle.length
            ? ` Tip: ${fromGoogle.length === 1 ? 'this file was' : `${fromGoogle.length} of these files were`} made in Google Slides — importing with Add slides → Google Slides link keeps the exact fonts and lets you update it later.`
            : '';
        if (errors.length) setNotice({ tone: 'error', text: errors.join(' ') + googleTip });
        else if (added.length) setNotice({ tone: 'info', text: (added.length === 1 ? `Added “${added[0]}”.` : `Added ${added.length} presentations.`) + googleTip });
    };

    const fetchGoogleSlides = async (rawUrl) => {
        const resolved = await resolveDeckUrl(rawUrl);
        const url = resolved.url || rawUrl;
        if (isCanvaUrl(url)) {
            throw new Error('Canva links can’t be controlled slide by slide. In Canva, choose Share → Download → PDF (or PowerPoint), then import the file.');
        }
        const parsed = parseSourceUrl(url, 1);
        if (!parsed || parsed.error || !parsed.state?.slideId) {
            throw new Error('That isn’t a Google Slides link. Copy the link from the deck’s Share button or the address bar.');
        }
        setImporting('Downloading from Google Slides…');
        const response = await authFetch(`/api/presentation/google-pdf?id=${encodeURIComponent(parsed.state.slideId)}`);
        if (!response.ok) throw await errorFromResponse(response, 'Couldn’t download that deck from Google Slides.');
        return { pdf: await response.arrayBuffer(), sourceUrl: url };
    };

    const importGoogle = async () => {
        const rawUrl = googleUrl.trim();
        if (!rawUrl) {
            setGoogleError('Paste a Google Slides link.');
            return;
        }
        setGoogleError('');
        setNotice(null);
        try {
            const { pdf, sourceUrl } = await fetchGoogleSlides(rawUrl);
            const { slides, title } = await pdfToSlides(pdf, 'the deck');
            const saved = await saveDeckToLibrary({ name: uniqueName(title || 'Google Slides deck'), type: 'Google Slides', slides, sourceUrl });
            setGoogleOpen(false);
            setGoogleUrl('');
            setNotice({ tone: 'info', text: `Added “${saved.item.name}”.` });
        } catch (err) {
            console.error(err);
            setGoogleError(err.message || 'Couldn’t import that deck.');
        } finally {
            setImporting('');
        }
    };

    // Re-download a Google deck after it's been edited (or turn an old live-link Google deck
    // into imported slides), keeping its name and place in the library.
    const refreshFromGoogle = async (item) => {
        const source = item?.sourceUrl || (isLiveLinkDeck(item) && !isCanvaUrl(item.url) ? item.url : '');
        if (!source || isImporting) return;
        setNotice(null);
        try {
            const { pdf } = await fetchGoogleSlides(source);
            const { slides } = await pdfToSlides(pdf, `“${item.name}”`);
            const saved = await saveDeckToLibrary({ id: item.id, name: item.name, type: 'Google Slides', slides, sourceUrl: source });
            replaceLiveDeck(saved);
            setNotice({ tone: 'info', text: `“${item.name}” is up to date (${slideCountLabel(saved.images.length)}).` });
        } catch (err) {
            console.error(err);
            setNotice({ tone: 'error', text: err.message || 'Couldn’t update that deck.' });
        } finally {
            setImporting('');
        }
    };

    // Files dragged anywhere onto the library import. Reordering slides is also a drag, so only
    // react when the drag actually carries files.
    const dragHasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    const dropProps = {
        onDragEnter: (e) => { if (dragHasFiles(e)) { e.preventDefault(); setIsDropActive(true); } },
        onDragOver: (e) => { if (dragHasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setIsDropActive(true); } },
        onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setIsDropActive(false); },
        onDrop: (e) => {
            if (!dragHasFiles(e)) return;
            e.preventDefault();
            setIsDropActive(false);
            importFiles(e.dataTransfer.files);
        }
    };

    // ---------------------------------------------------------------- library actions

    const removeFromLibrary = (item) => {
        const onAir = liveItem?.id === item.id && isLive;
        if (!confirm(onAir
            ? `“${item.name}” is on air. Delete it anyway? It stays on air until you press Clear.`
            : `Delete “${item.name}” from the library? This can’t be undone.`)) return;
        setLibrary(current => current.filter(i => i.id !== item.id));
        deleteDeckImages(item.id);
        if (openId === item.id) setOpenId(null);
    };

    const clearLibrary = () => {
        setMoreMenuOpen(false);
        if (!library.length) return;
        if (!confirm(`Delete all ${library.length} presentations from the library? This can’t be undone.`)) return;
        library.forEach(item => deleteDeckImages(item.id));
        setLibrary([]);
        setOpenId(null);
    };

    const startRename = (item) => {
        setRenamingId(item.id);
        setRenameValue(item.name);
    };

    const commitRename = () => {
        const item = library.find(i => i.id === renamingId);
        setRenamingId(null);
        if (!item) return;
        const trimmed = renameValue.trim();
        if (!trimmed || trimmed === item.name) return;
        const nextName = uniqueName(trimmed, item.id);
        setLibrary(current => current.map(i => i.id === item.id ? { ...i, name: nextName } : i));
        // The on-air deck is matched by name, so keep its title in step.
        if (hasSlides && presState.title === item.name) {
            const nextState = { ...presState, title: nextName };
            setPresState(nextState);
            emitState(nextState);
        }
    };

    const filteredLibrary = useMemo(() => {
        const query = search.trim().toLowerCase();
        if (!query) return library;
        return library.filter(item => item.name?.toLowerCase().includes(query) || deckLabel(item).toLowerCase().includes(query));
    }, [library, search]);

    // ---------------------------------------------------------------- edit slides

    const startEditing = async (item) => {
        const stored = await getDeckImages(item.id);
        setEditSlides(stored.images.map((src, i) => ({ key: `${i}-${newId()}`, src, thumb: stored.thumbs[i] || src })));
    };

    const moveEdit = (from, to) => {
        if (!editSlides || to < 0 || to >= editSlides.length || from === to) return;
        setEditSlides(current => {
            const next = [...current];
            const [item] = next.splice(from, 1);
            next.splice(to, 0, item);
            return next;
        });
    };

    const saveEdits = async (item) => {
        if (!editSlides) return;
        if (!editSlides.length) {
            setNotice({ tone: 'error', text: 'A presentation needs at least one slide. To remove the whole thing, delete it instead.' });
            return;
        }
        try {
            const saved = await saveDeckToLibrary({ id: item.id, name: item.name, type: item.type, slides: editSlides, sourceUrl: item.sourceUrl });
            replaceLiveDeck(saved);
            setEditSlides(null);
        } catch (err) {
            setNotice({ tone: 'error', text: err.message || 'Couldn’t save the changes.' });
        }
    };

    // Menus close on outside click / Escape, as on the Media page.
    useEffect(() => {
        if (!addMenuOpen && !moreMenuOpen) return undefined;
        const onPointerDown = (e) => {
            if (addMenuRef.current && !addMenuRef.current.contains(e.target)) setAddMenuOpen(false);
            if (moreMenuRef.current && !moreMenuRef.current.contains(e.target)) setMoreMenuOpen(false);
        };
        const onKeyDown = (e) => { if (e.key === 'Escape') { setAddMenuOpen(false); setMoreMenuOpen(false); } };
        document.addEventListener('mousedown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [addMenuOpen, moreMenuOpen]);

    // ---------------------------------------------------------------- output-side rendering

    // The on-air deck's slides, for the controls box. Prefers the cacheable HTTP endpoint —
    // required on /remote, where the server sends `images: []`.
    const renderLiveSlide = (index) => {
        if (index < 0 || index >= presState.totalSlides) return null;
        if (presState.mode === 'images') {
            const src = presState.deckId
                ? slideImageUrl(index, presState.deckId, { w: THUMB_MAX_WIDTH })
                : (presState.thumbs?.[index] || presState.images[index] || '');
            return src ? <img src={src} alt={`Slide ${index + 1}`} decoding="async" className="absolute inset-0 h-full w-full object-contain" /> : null;
        }
        const src = presState.isCanva ? presState.baseUrl : presState.baseUrl + (index + 1);
        return <iframe src={src} title={`Slide ${index + 1}`} tabIndex={-1} className="pointer-events-none absolute left-0 top-0 h-[1000%] w-[1000%] origin-top-left scale-[0.1] border-none" />;
    };

    // ---------------------------------------------------------------- shared styles (match Media)

    const addMenuItemClass = 'flex w-full flex-col items-start rounded-lg px-3 py-2.5 text-left text-sm font-semibold text-slate-800 transition hover:bg-indigo-600/10 dark:text-slate-100';
    const roundButtonClass = 'flex h-11 w-11 flex-none items-center justify-center rounded-full border border-slate-300 text-slate-700 transition hover:border-indigo-500 hover:text-indigo-500 active:scale-95 disabled:opacity-40 disabled:hover:border-slate-300 disabled:hover:text-slate-700 dark:border-slate-700 dark:text-slate-200';
    const smallIconButton = 'flex h-9 w-9 flex-none items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-500/10 hover:text-slate-900 active:scale-95 disabled:opacity-30 disabled:hover:bg-transparent dark:hover:text-white';
    const cardActionClass = 'rounded bg-black/70 p-1 text-white shadow transition hover:bg-indigo-600';
    const outlineButton = 'flex h-8 items-center gap-1.5 rounded-lg border border-slate-300 px-2.5 text-xs font-medium text-slate-600 transition hover:border-slate-400 hover:text-slate-900 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:text-white';

    const onAirTag = (text) => <span className="whitespace-nowrap rounded bg-red-600 px-2 py-0.5 text-[11px] font-bold tracking-wider text-white">{text}</span>;
    const deckStatus = (item) => {
        if (liveItem?.id !== item.id) return null;
        if (presState.isCanva) return onAirTag(isLive ? 'ON AIR' : 'READY');
        return isLive
            ? onAirTag(`ON AIR · ${presState.currentIdx + 1}`)
            : <span className="whitespace-nowrap rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-bold tracking-wider text-amber-700 dark:text-amber-300">READY · {presState.currentIdx + 1}</span>;
    };

    // ---------------------------------------------------------------- controls box (under Live Preview)

    const renderDock = () => {
        if (!isActive && !hasSlides) return null;
        const thumbBox = (index, label, highlight) => (
            <div className="min-w-0">
                <p className="mb-1 text-[10px] font-bold uppercase tracking-widest text-slate-500">{label}</p>
                <div className={`relative aspect-video overflow-hidden rounded-md bg-black ${highlight ? (isLive ? 'ring-2 ring-red-500' : 'ring-2 ring-amber-500') : 'ring-1 ring-slate-300 dark:ring-slate-700'}`}>
                    {index < presState.totalSlides ? renderLiveSlide(index) : (
                        <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold uppercase tracking-widest text-slate-500">End</span>
                    )}
                </div>
            </div>
        );
        const pill = isLive
            ? <span className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-bold tracking-wider text-white">ON AIR</span>
            : hasSlides
                ? <span className="rounded bg-amber-500 px-2 py-0.5 text-[10px] font-bold tracking-wider text-black">READY</span>
                : <span className="rounded bg-slate-500/15 px-2 py-0.5 text-[10px] font-bold tracking-wider text-slate-500">NOTHING ON AIR</span>;

        return (
            <section aria-label="Slide controls" className={`surface rounded-lg p-3 ${isLive ? 'ring-2 ring-red-500/40' : ''}`}>
                <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-bold uppercase tracking-widest text-slate-500">Slide Controls</h3>
                    {pill}
                </div>

                {!hasSlides ? (
                    <p className="mt-2 text-sm text-slate-500">Open a presentation and click a slide to put it on air.</p>
                ) : (
                    <>
                        <p className="mt-2 truncate text-sm font-semibold text-slate-800 dark:text-slate-100" title={liveDeckName}>{liveDeckName}</p>
                        <p className="text-xs text-slate-500">
                            {presState.isCanva ? 'Canva keeps track of its own slides' : `Slide ${presState.currentIdx + 1} of ${presState.totalSlides}`}
                        </p>

                        {!presState.isCanva && (
                            <div className="mt-3 grid grid-cols-2 gap-2">
                                {thumbBox(presState.currentIdx, isLive ? 'On air' : 'Current', true)}
                                {thumbBox(presState.currentIdx + 1, 'Up next', false)}
                            </div>
                        )}

                        <div className="mt-3 flex items-center justify-center gap-2">
                            <button onClick={() => navigate('first')} disabled={presState.isCanva || atFirst} aria-label="First slide" title="First slide (Home)" className={smallIconButton}><ChevronsLeft className="h-5 w-5" /></button>
                            <button onClick={() => navigate('prev')} disabled={!presState.isCanva && atFirst} aria-label="Previous slide" title="Previous slide (←)" className={roundButtonClass}><ChevronLeft className="h-5 w-5" /></button>
                            <button onClick={() => navigate('next')} disabled={!presState.isCanva && atLast} aria-label="Next slide" title="Next slide (→ or Space)"
                                className="flex h-14 w-14 flex-none items-center justify-center rounded-full bg-slate-900 text-white shadow transition hover:bg-indigo-600 active:scale-95 disabled:opacity-30 disabled:hover:bg-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-indigo-400 dark:disabled:hover:bg-slate-100">
                                <ChevronRight className="h-7 w-7" />
                            </button>
                            <button onClick={() => navigate('last')} disabled={presState.isCanva || atLast} aria-label="Last slide" title="Last slide (End)" className={smallIconButton}><ChevronsRight className="h-5 w-5" /></button>
                        </div>
                    </>
                )}

                <button onClick={clearOutput} disabled={!hasSlides}
                    className="mt-3 h-10 w-full rounded-lg border border-red-600/40 bg-red-600/10 text-xs font-bold uppercase tracking-wider text-red-600 transition hover:bg-red-600 hover:text-white disabled:opacity-40 disabled:hover:bg-red-600/10 disabled:hover:text-red-600">
                    Clear
                </button>
            </section>
        );
    };

    // ---------------------------------------------------------------- open deck (fold-out)

    const renderOpenSlides = (item) => {
        const isLiveDeck = liveItem?.id === item.id;
        const linkDeck = isLiveLinkDeck(item);
        const isCanvaLink = linkDeck && isCanvaUrl(item.url);
        const canEdit = !linkDeck;
        const canUpdate = Boolean(item.sourceUrl) || (linkDeck && !isCanvaLink);
        const thumbs = openThumbs.id === item.id ? openThumbs.thumbs : null;
        const count = linkDeck ? (isCanvaLink ? 1 : Number(item.totalSlides) || 1) : (thumbs?.length ?? item.totalSlides ?? 0);
        const tileGrid = 'grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-2';

        const linkSlideSrc = (index) => {
            if (isCanvaLink) return normalizeCanvaUrl(item.url);
            const parsed = parseSourceUrl(item.url, item.totalSlides);
            return parsed?.state?.baseUrl ? parsed.state.baseUrl + (index + 1) : '';
        };

        return (
            <div className="space-y-2 px-1 pb-1 pt-2" onClick={e => e.stopPropagation()}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-slate-500">
                        {editSlides
                            ? 'Drag slides to reorder them. Hover a slide to move or remove it.'
                            : isLiveDeck && isLive
                                ? 'This presentation is on air. Click a slide to cut to it.'
                                : 'Click a slide to put it on air.'}
                    </p>
                    <div className="flex items-center gap-2">
                        {editSlides ? (
                            <>
                                <button onClick={() => setEditSlides(null)} className={outlineButton}>Cancel</button>
                                <button onClick={() => saveEdits(item)} className="flex h-8 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 text-xs font-semibold text-white transition hover:bg-indigo-500"><Check className="h-3.5 w-3.5" /> Save changes</button>
                            </>
                        ) : (
                            <>
                                {canUpdate && (
                                    <button onClick={() => refreshFromGoogle(item)} disabled={isImporting} className={outlineButton} title={linkDeck ? 'Copy every slide in, so the app can show and pick them' : 'Pull in changes made in Google Slides'}>
                                        <RefreshCw className="h-3.5 w-3.5" /> {linkDeck ? 'Import slides from Google' : 'Update from Google'}
                                    </button>
                                )}
                                {canEdit && <button onClick={() => startEditing(item)} className={outlineButton}><Pencil className="h-3.5 w-3.5" /> Edit slides</button>}
                            </>
                        )}
                    </div>
                </div>

                {isCanvaLink && !editSlides && (
                    <p className="rounded-lg bg-purple-500/10 px-3 py-2 text-xs leading-relaxed text-purple-700 dark:text-purple-300">
                        This is an old Canva link. Canva runs its own viewer, so the app can’t see or pick its slides. In Canva, choose Share → Download → PDF, then import that file for full control.
                    </p>
                )}

                {editSlides ? (
                    <div className={tileGrid}>
                        {editSlides.map((slide, idx) => (
                            <div
                                key={slide.key}
                                draggable
                                onDragStart={(e) => { setDraggedEditIdx(idx); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(idx)); }}
                                onDragEnd={() => setDraggedEditIdx(null)}
                                onDragOver={(e) => { if (draggedEditIdx !== null) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
                                onDrop={(e) => { if (draggedEditIdx === null) return; e.preventDefault(); moveEdit(draggedEditIdx, idx); setDraggedEditIdx(null); }}
                                className={`group relative aspect-video cursor-grab overflow-hidden rounded-lg bg-black ring-1 ring-slate-300 active:cursor-grabbing dark:ring-slate-700 ${draggedEditIdx === idx ? 'opacity-40' : ''}`}
                            >
                                <img src={slide.thumb} alt={`Slide ${idx + 1}`} className="pointer-events-none absolute inset-0 h-full w-full object-contain" />
                                <span className="absolute bottom-1 left-1 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-bold text-white">{idx + 1}</span>
                                <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                                    <button onClick={() => moveEdit(idx, idx - 1)} disabled={idx === 0} aria-label={`Move slide ${idx + 1} earlier`} title="Move earlier" className={`${cardActionClass} disabled:opacity-30`}><ChevronLeft className="h-3.5 w-3.5" /></button>
                                    <button onClick={() => moveEdit(idx, idx + 1)} disabled={idx === editSlides.length - 1} aria-label={`Move slide ${idx + 1} later`} title="Move later" className={`${cardActionClass} disabled:opacity-30`}><ChevronRight className="h-3.5 w-3.5" /></button>
                                    <button onClick={() => setEditSlides(current => current.filter((_, i) => i !== idx))} aria-label={`Remove slide ${idx + 1}`} title="Remove slide" className={`${cardActionClass} hover:!bg-red-600`}><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : !linkDeck && !thumbs ? (
                    <div className="flex items-center gap-2 py-4 text-xs text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" /> Loading slides…</div>
                ) : (
                    <div className={tileGrid}>
                        {Array.from({ length: count }, (_, i) => {
                            const isOnAir = isLiveDeck && !presState.isCanva && i === presState.currentIdx;
                            return (
                                <button
                                    key={`${item.id}-${i}`}
                                    ref={isOnAir ? liveTileRef : null}
                                    onClick={() => takeSlide(item, i)}
                                    aria-label={`Slide ${i + 1}${isOnAir ? (isLive ? ', on air' : ', ready') : ''}`}
                                    aria-current={isOnAir ? 'true' : undefined}
                                    className={`group relative aspect-video overflow-hidden rounded-lg bg-black transition active:scale-[0.98] ${isOnAir ? (isLive ? 'ring-2 ring-red-500' : 'ring-2 ring-amber-500') : 'ring-1 ring-slate-300 hover:ring-2 hover:ring-indigo-500 dark:ring-slate-700'}`}
                                >
                                    {linkDeck ? (
                                        <LazyMount className="absolute inset-0">
                                            <iframe src={linkSlideSrc(i)} title={`Slide ${i + 1}`} tabIndex={-1} className="pointer-events-none absolute left-0 top-0 h-[1000%] w-[1000%] origin-top-left scale-[0.1] border-none" />
                                        </LazyMount>
                                    ) : (
                                        <img src={thumbs[i]} alt={`Slide ${i + 1}`} loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-contain" />
                                    )}
                                    <span className="absolute bottom-1 left-1 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-bold text-white">{i + 1}</span>
                                    {isOnAir && <span className="absolute left-1 top-1">{isLive ? onAirTag('ON AIR') : <span className="rounded bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-black">READY</span>}</span>}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>
        );
    };

    // ---------------------------------------------------------------- library views

    const cover = (item, className) => {
        const Icon = deckIcon(getDeckType(item));
        return (
            <div className={`relative overflow-hidden bg-black ${className}`}>
                {item.cover
                    ? <img src={item.cover} alt="" className="absolute inset-0 h-full w-full object-contain" />
                    : <div className="absolute inset-0 flex items-center justify-center bg-slate-800"><Icon className="h-6 w-6 text-slate-500" /></div>}
            </div>
        );
    };

    const itemActions = (item, className = '') => (
        <div className={`flex gap-1 ${className}`} onClick={e => e.stopPropagation()}>
            <button onClick={() => startRename(item)} aria-label={`Rename ${item.name}`} title="Rename" className={cardActionClass}><Pencil className="h-3.5 w-3.5" /></button>
            <button onClick={() => removeFromLibrary(item)} aria-label={`Delete ${item.name}`} title="Delete" className={`${cardActionClass} hover:!bg-red-600`}><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
    );

    const nameField = (item, textClass) => (renamingId === item.id ? (
        <input
            type="text"
            autoFocus
            value={renameValue}
            onClick={e => e.stopPropagation()}
            onChange={e => setRenameValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenamingId(null); }}
            onBlur={commitRename}
            aria-label="Presentation name"
            className="control-field h-7 w-full px-2 text-[13px]"
        />
    ) : (
        <p className={`truncate font-semibold text-slate-800 dark:text-slate-100 ${textClass}`} title={item.name}>{item.name}</p>
    ));

    const renderList = () => (
        <div className="flex flex-col gap-2">
            {filteredLibrary.map(item => {
                const isOpen = openId === item.id;
                const onAir = liveItem?.id === item.id && isLive;
                return (
                    <div key={item.id} className={`media-card overflow-hidden rounded-xl transition ${onAir ? 'ring-2 ring-red-500' : isOpen ? 'ring-2 ring-indigo-500/60' : ''}`}>
                        <div
                            role="button"
                            tabIndex={0}
                            aria-expanded={isOpen}
                            onClick={() => renamingId !== item.id && toggleOpen(item)}
                            onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); toggleOpen(item); } }}
                            className="group flex h-[72px] cursor-pointer items-center gap-3 pr-3 focus:outline-none focus-visible:bg-indigo-500/10"
                        >
                            {cover(item, 'h-full flex-none w-32')}
                            <div className="min-w-0 flex-1">
                                {nameField(item, 'text-[13px]')}
                                <p className="mt-0.5 truncate text-[11px] font-semibold uppercase tracking-wider text-slate-500">{deckLabel(item)} · {slideCountLabel(item.totalSlides || 1)}</p>
                            </div>
                            {deckStatus(item)}
                            {itemActions(item, 'opacity-0 transition group-hover:opacity-100 focus-within:opacity-100')}
                            <ChevronDown className={`h-5 w-5 flex-none text-slate-400 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                        </div>
                        {isOpen && <div className="border-t section-rule px-2 pb-2">{renderOpenSlides(item)}</div>}
                    </div>
                );
            })}
        </div>
    );

    // Grid: the open deck's slides fold out as a full-width band right under its row of cards.
    // `grid-flow-row-dense` lets the cards after it backfill the rest of that row, so the band
    // always sits directly below the card that was clicked.
    const renderGrid = () => (
        <div className="grid grid-flow-row-dense grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-3 @2xl:gap-4">
            {filteredLibrary.map(item => {
                const isOpen = openId === item.id;
                const onAir = liveItem?.id === item.id && isLive;
                return [
                    <div
                        key={item.id}
                        role="button"
                        tabIndex={0}
                        aria-expanded={isOpen}
                        onClick={() => renamingId !== item.id && toggleOpen(item)}
                        onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); toggleOpen(item); } }}
                        className={`media-card group relative flex cursor-pointer flex-col overflow-hidden rounded-xl transition focus:outline-none ${onAir ? 'ring-2 ring-red-500' : isOpen ? 'ring-2 ring-indigo-500' : ''}`}
                    >
                        <div className="relative">
                            {cover(item, 'aspect-video w-full')}
                            <span className="absolute left-2 top-2">{deckStatus(item)}</span>
                            <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-semibold text-white">{slideCountLabel(item.totalSlides || 1)}</span>
                            {itemActions(item, 'absolute right-2 top-2 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100')}
                        </div>
                        <div className="flex min-w-0 items-center gap-1 px-3 py-2">
                            <div className="min-w-0 flex-1">
                                {nameField(item, 'text-[13px]')}
                                <p className="mt-0.5 truncate text-[11px] font-semibold uppercase tracking-wider text-slate-500">{deckLabel(item)}</p>
                            </div>
                            <ChevronDown className={`h-4 w-4 flex-none text-slate-400 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                        </div>
                    </div>,
                    isOpen && (
                        <div key={`${item.id}-band`} className="col-span-full rounded-xl bg-indigo-500/5 p-2 ring-1 ring-indigo-500/30">
                            <p className="px-1 text-[13px] font-semibold text-slate-800 dark:text-slate-100">{item.name}</p>
                            {renderOpenSlides(item)}
                        </div>
                    )
                ];
            })}
        </div>
    );

    // ---------------------------------------------------------------- layout

    const dock = renderDock();

    return (
        <div className="@container flex flex-col gap-4">
            <input
                ref={fileInputRef}
                type="file"
                accept={FILE_ACCEPT}
                multiple
                className="hidden"
                onChange={e => importFiles(e.target.files)}
            />

            {/* ===== Header: search · view · ⋯ · Add (same shape as Media) ===== */}
            <div className="flex items-center gap-2 @xl:gap-3">
                <label className="control-field flex h-9 min-w-0 flex-1 items-center gap-2 px-3" style={{ maxWidth: '18rem' }}>
                    <Search className="h-4 w-4 flex-none text-slate-400" />
                    <input
                        type="text"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        placeholder="Search presentations"
                        aria-label="Search presentations"
                        className="min-w-0 flex-1 bg-transparent text-sm outline-none"
                    />
                    {search && (
                        <button onClick={() => setSearch('')} aria-label="Clear search" className="text-slate-400 hover:text-slate-600"><X className="h-4 w-4" /></button>
                    )}
                </label>
                <div className="ml-auto flex flex-none items-center gap-2">
                    <div className="surface-muted flex items-center rounded-lg p-1">
                        <button onClick={() => setViewMode('list')} aria-label="List view" title="List view" aria-pressed={viewMode === 'list'} className={`rounded-md p-1.5 transition ${viewMode === 'list' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}`}><List className="h-4 w-4" /></button>
                        <button onClick={() => setViewMode('grid')} aria-label="Grid view" title="Grid view" aria-pressed={viewMode === 'grid'} className={`rounded-md p-1.5 transition ${viewMode === 'grid' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}`}><Grid className="h-4 w-4" /></button>
                    </div>
                    <div className="relative" ref={moreMenuRef}>
                        <button onClick={() => setMoreMenuOpen(open => !open)} aria-haspopup="menu" aria-expanded={moreMenuOpen} aria-label="Library options" title="Library options"
                            className="surface-muted flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 transition hover:text-slate-800 dark:hover:text-slate-200">
                            <MoreHorizontal className="h-5 w-5" />
                        </button>
                        {moreMenuOpen && (
                            <div role="menu" className="surface-raised absolute right-0 top-12 z-30 w-72 rounded-xl p-1.5 shadow-2xl">
                                <button role="menuitem" onClick={clearLibrary} disabled={library.length === 0}
                                    className="flex w-full flex-col items-start rounded-lg px-3 py-2.5 text-left text-sm font-semibold text-red-600 transition hover:bg-red-600/10 disabled:cursor-not-allowed disabled:opacity-40">
                                    Clear entire library…
                                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">Deletes every saved presentation. You’ll be asked to confirm.</span>
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="relative" ref={addMenuRef}>
                        <button
                            onClick={() => setAddMenuOpen(open => !open)}
                            aria-haspopup="menu"
                            aria-expanded={addMenuOpen}
                            disabled={isImporting}
                            className="flex h-9 items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 text-[13px] font-semibold text-white shadow-sm transition hover:bg-indigo-500 active:scale-95 disabled:opacity-50"
                        >
                            <Plus className="h-4 w-4" />
                            Add<span className="-ml-1 hidden @md:inline">&nbsp;slides</span>
                            <ChevronDown className="h-4 w-4 opacity-80" />
                        </button>
                        {addMenuOpen && (
                            <div role="menu" className="surface-raised absolute right-0 top-12 z-30 w-80 rounded-xl p-1.5 shadow-2xl">
                                <button role="menuitem" onClick={() => { setAddMenuOpen(false); fileInputRef.current?.click(); }} className={addMenuItemClass}>
                                    PowerPoint, Keynote or PDF
                                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">From your computer, or drag files onto the page</span>
                                </button>
                                <button role="menuitem" onClick={() => { setAddMenuOpen(false); fileInputRef.current?.click(); }} className={addMenuItemClass}>
                                    Images
                                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">Pick several — each image becomes a slide</span>
                                </button>
                                <div className="section-rule my-1 h-px" />
                                <button role="menuitem" onClick={() => { setAddMenuOpen(false); setGoogleOpen(true); setGoogleError(''); }} className={addMenuItemClass}>
                                    Google Slides link
                                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">Imports every slide; update it any time</span>
                                </button>
                                <p className="px-3 pb-2 pt-1 text-xs text-slate-500 dark:text-slate-400">
                                    Using Canva? Choose Share → Download → PDF or PowerPoint in Canva, then import the file here.
                                </p>
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* ===== Google Slides panel (opens from the Add menu, like Media's add panels) ===== */}
            {googleOpen && (
                <div className="surface space-y-3 rounded-xl p-4">
                    <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Import from Google Slides</h3>
                        <button onClick={() => { setGoogleOpen(false); setGoogleError(''); }} className="control-button-muted px-3 py-1.5 text-xs font-bold">Done</button>
                    </div>
                    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); importGoogle(); }}>
                        <input type="text" value={googleUrl} onChange={e => { setGoogleUrl(e.target.value); setGoogleError(''); }} placeholder="Paste a Google Slides link" autoFocus
                            className="control-field h-10 flex-1 px-3 text-sm" />
                        <button type="submit" disabled={isImporting} className="h-10 flex-none rounded-lg bg-indigo-600 px-4 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50">
                            {isImporting ? 'Importing…' : 'Import'}
                        </button>
                    </form>
                    {googleError
                        ? <p role="alert" className="text-xs font-medium text-red-600 dark:text-red-400">{googleError}</p>
                        : <p className="text-xs text-slate-500 dark:text-slate-400">The deck must be shared as “Anyone with the link”. Every slide is copied in, so it works without internet once imported.</p>}
                </div>
            )}

            {notice && (
                <div role={notice.tone === 'error' ? 'alert' : 'status'} className={`flex items-start justify-between gap-3 rounded-lg px-3 py-2 text-sm ${notice.tone === 'error' ? 'bg-red-500/10 text-red-700 dark:text-red-300' : 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'}`}>
                    <span>{notice.text}</span>
                    <button onClick={() => setNotice(null)} aria-label="Dismiss" className="flex-none rounded p-0.5 hover:bg-black/5"><X className="h-4 w-4" /></button>
                </div>
            )}

            {isImporting && (
                <div role="status" className="surface flex items-center gap-3 rounded-xl px-4 py-3">
                    <LoaderCircle className="h-5 w-5 flex-none animate-spin text-indigo-500" />
                    <span className="text-sm font-medium text-slate-700 dark:text-slate-200">{importing}</span>
                </div>
            )}

            {/* Remote browsers have no Live Preview column to dock into. */}
            {!dockEl && dock}

            {/* ===== Library (also a drop target for files from your computer) ===== */}
            <div className="relative min-w-0" {...dropProps}>
                {isDropActive && (
                    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-indigo-500 bg-indigo-500/10">
                        <div className="flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-lg">
                            <Upload className="h-4 w-4" /> Drop to add to the slide library
                        </div>
                    </div>
                )}

                <h2 className="mb-3 truncate text-base font-semibold text-slate-800 dark:text-slate-100">
                    Presentations
                    <span className="ml-2 text-sm font-medium text-slate-500">{filteredLibrary.length}</span>
                </h2>

                {filteredLibrary.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-slate-300 py-16 text-center dark:border-slate-700">
                        <Presentation className="h-8 w-8 text-slate-400" />
                        <p className="text-sm font-semibold text-slate-600 dark:text-slate-300">
                            {search ? 'No presentations match your search' : 'Your slide library is empty'}
                        </p>
                        {!search && (
                            <>
                                <p className="text-xs text-slate-500">Drag a PowerPoint, Keynote or PDF file here, or use <strong>Add slides</strong>.</p>
                                <button onClick={() => fileInputRef.current?.click()} className="mt-2 flex h-9 items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 text-[13px] font-semibold text-white transition hover:bg-indigo-500">
                                    <Upload className="h-4 w-4" /> Import a file
                                </button>
                            </>
                        )}
                    </div>
                ) : viewMode === 'grid' ? renderGrid() : renderList()}
            </div>

            {dockEl && dock && createPortal(dock, dockEl)}
        </div>
    );
}
