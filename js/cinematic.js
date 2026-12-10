(function () {
    'use strict';

    const DEFAULT_CONFIG = {
        musicSrc: 'assets/music/background.mp3',
        lyricsSrc: 'assets/music/Roi Mot Ngay.lrc',
        lyricsEnabled: true,
        lyricsOffsetSec: 0,
        syncSlidesToMusic: true,
        endingFadeReserveSec: 2.0,
        defaultVolume: 0.65,
        slideDuration: 5200,
        transitionDuration: 1050,
        musicFadeInMs: 2200,
        musicFadeOutMs: 2400,
        hudAutoHideMs: 3200
    };

    const KB_CLASSES = [
        'cm-kb-zoom-in',
        'cm-kb-zoom-out',
        'cm-kb-pan-right',
        'cm-kb-pan-left'
    ];

    let cachedGrainUrl = null;

    function getConfig() {
        const userConfig = (typeof window.CINEMATIC_CONFIG === 'object' && window.CINEMATIC_CONFIG)
            ? window.CINEMATIC_CONFIG
            : {};
        const merged = Object.assign({}, DEFAULT_CONFIG, userConfig);
        merged._hasExplicitSlideDuration = typeof userConfig.slideDuration === 'number';
        return merged;
    }

    function getSlides() {
        let rawList = [];
        try {
            if (typeof galleryImages !== 'undefined' && Array.isArray(galleryImages)) {
                rawList = galleryImages;
            } else if (Array.isArray(window.galleryImages)) {
                rawList = window.galleryImages;
            }
        } catch (err) {
            rawList = Array.isArray(window.galleryImages) ? window.galleryImages : [];
        }

        return rawList
            .map(function (entry) {
                if (typeof entry === 'string' && entry.trim()) {
                    return { src: entry.trim(), caption: '' };
                }
                if (entry && typeof entry === 'object' && typeof entry.src === 'string' && entry.src.trim()) {
                    return {
                        src: entry.src.trim(),
                        caption: entry.caption ? String(entry.caption).trim() : ''
                    };
                }
                return null;
            })
            .filter(Boolean);
    }

    function padTwo(num) {
        return num < 10 ? '0' + num : String(num);
    }

    function parseTimestampParts(minsStr, secsStr, fracStr) {
        const mins = Number(minsStr) || 0;
        const secs = Number(secsStr) || 0;
        const fracRaw = fracStr || '0';
        const frac = fracRaw.length === 3
            ? Number(fracRaw) / 1000
            : fracRaw.length === 2
                ? Number(fracRaw) / 100
                : Number(fracRaw) / 10;
        return mins * 60 + secs + frac;
    }

    function parseEnhancedWordTokens(rawBody, lineStartTime, fileOffsetSec) {
        const inlineRegex = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>/g;
        if (!inlineRegex.test(rawBody)) {
            return null;
        }
        inlineRegex.lastIndex = 0;

        const segments = [];
        let lastTagEnd = 0;
        let currentStart = lineStartTime;
        let match;

        while ((match = inlineRegex.exec(rawBody)) !== null) {
            const chunk = rawBody.slice(lastTagEnd, match.index);
            if (chunk.trim()) {
                segments.push({ text: chunk.trim(), startTime: currentStart });
            }
            currentStart = Math.max(0, parseTimestampParts(match[1], match[2], match[3]) + fileOffsetSec);
            lastTagEnd = inlineRegex.lastIndex;
        }

        const trailing = rawBody.slice(lastTagEnd);
        if (trailing.trim()) {
            segments.push({ text: trailing.trim(), startTime: currentStart });
        }

        return segments.length ? segments : null;
    }

    function buildWordWindows(item, nextItem) {
        if (!item.text) {
            item.endTime = item.time;
            item.words = [];
            return;
        }

        const rawWords = item.text.split(/\s+/).filter(Boolean);
        const rawGap = nextItem ? Math.max(0.25, nextItem.time - item.time) : null;
        let singDur;

        if (!nextItem) {
            singDur = Math.max(2.4, Math.min(5.0, rawWords.length * 0.45 + 0.8));
        } else if (!nextItem.text) {
            singDur = rawGap * 0.90;
        } else if (rawGap <= 4.5) {
            singDur = rawGap * 0.92;
        } else {
            singDur = Math.min(rawGap * 0.90, Math.max(3.4, rawWords.length * 0.48 + 0.9));
        }

        item.endTime = item.time + Math.max(0.25, singDur);

        if (item.inlineSegments && item.inlineSegments.length) {
            const words = [];
            for (let s = 0; s < item.inlineSegments.length; s++) {
                const seg = item.inlineSegments[s];
                const nextSeg = item.inlineSegments[s + 1];
                const segEnd = nextSeg
                    ? Math.max(seg.startTime + 0.08, nextSeg.startTime)
                    : Math.max(seg.startTime + 0.15, item.endTime);
                const segWords = seg.text.split(/\s+/).filter(Boolean);
                const perWord = (segEnd - seg.startTime) / Math.max(1, segWords.length);
                for (let k = 0; k < segWords.length; k++) {
                    words.push({
                        text: segWords[k],
                        startTime: seg.startTime + k * perWord,
                        endTime: seg.startTime + (k + 1) * perWord
                    });
                }
            }
            item.words = words;
            return;
        }

        let totalWeight = 0;
        const weights = [];
        for (let w = 0; w < rawWords.length; w++) {
            const word = rawWords[w];
            const cleanLen = word.replace(/[(),.?!;:'"…\-]/g, '').length;
            const hasPause = /[,?!;…)]$/.test(word);
            const weight = Math.max(2, cleanLen + 1.1 + (hasPause ? 1.2 : 0));
            weights.push(weight);
            totalWeight += weight;
        }

        const totalSpan = item.endTime - item.time;
        let cumWeight = 0;
        const words = [];
        for (let w = 0; w < rawWords.length; w++) {
            const startRatio = cumWeight / totalWeight;
            cumWeight += weights[w];
            const endRatio = cumWeight / totalWeight;
            words.push({
                text: rawWords[w],
                startTime: item.time + totalSpan * startRatio,
                endTime: item.time + totalSpan * endRatio
            });
        }
        item.words = words;
    }

    function parseLrc(rawText) {
        if (!rawText || typeof rawText !== 'string') return [];
        const lines = rawText.split(/\r?\n/);
        const items = [];
        let fileOffsetSec = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            const offsetMatch = line.match(/^\[offset:([+-]?\d+)\]$/i);
            if (offsetMatch) {
                fileOffsetSec = (Number(offsetMatch[1]) || 0) / 1000;
                continue;
            }

            const timeTags = [];
            const tagRegex = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
            let match;
            let lastIndex = 0;

            while ((match = tagRegex.exec(line)) !== null) {
                timeTags.push(parseTimestampParts(match[1], match[2], match[3]));
                lastIndex = tagRegex.lastIndex;
            }

            if (timeTags.length > 0) {
                const rawBody = line.slice(lastIndex).trim();
                for (let j = 0; j < timeTags.length; j++) {
                    const lineTime = Math.max(0, timeTags[j] + fileOffsetSec);
                    const inlineSegments = parseEnhancedWordTokens(rawBody, lineTime, fileOffsetSec);
                    const cleanText = inlineSegments
                        ? inlineSegments.map(function (seg) { return seg.text; }).join(' ')
                        : rawBody;
                    items.push({
                        time: lineTime,
                        endTime: lineTime,
                        text: cleanText,
                        inlineSegments: inlineSegments,
                        words: []
                    });
                }
            }
        }

        items.sort(function (a, b) {
            return a.time - b.time;
        });

        for (let i = 0; i < items.length; i++) {
            buildWordWindows(items[i], items[i + 1]);
            delete items[i].inlineSegments;
        }

        return items;
    }

    function createGrainDataUrl() {
        if (cachedGrainUrl !== null) return cachedGrainUrl;
        try {
            const size = 180;
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                cachedGrainUrl = '';
                return '';
            }
            const imgData = ctx.createImageData(size, size);
            const data = imgData.data;
            for (let i = 0; i < data.length; i += 4) {
                const shade = (Math.random() * 255) | 0;
                data[i] = shade;
                data[i + 1] = shade;
                data[i + 2] = shade;
                data[i + 3] = 28;
            }
            ctx.putImageData(imgData, 0, 0);
            cachedGrainUrl = canvas.toDataURL('image/png');
        } catch (err) {
            cachedGrainUrl = '';
        }
        return cachedGrainUrl;
    }

    const ICONS = {
        close: '<path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
        play: '<path d="M7.5 5.25l11 6.75-11 6.75V5.25z" fill="currentColor"/>',
        pause: '<rect x="6.5" y="5" width="3.5" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="3.5" height="14" rx="1" fill="currentColor"/>',
        prev: '<path d="M6.5 5.5v13M18 6l-8.5 6 8.5 6V6z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        next: '<path d="M17.5 5.5v13M6 6l8.5 6L6 18V6z" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        volumeHigh: '<path d="M11 5L6 9H3v6h3l5 4V5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M15.5 8.5a5 5 0 010 7M18.5 5.8a8.5 8.5 0 010 12.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
        volumeLow: '<path d="M11 5L6 9H3v6h3l5 4V5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M15.5 8.5a5 5 0 010 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
        volumeMuted: '<path d="M11 5L6 9H3v6h3l5 4V5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" fill="none"/><path d="M16 9.5l5 5M21 9.5l-5 5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>',
        expand: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        compress: '<path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        replay: '<path d="M3 12a9 9 0 103-6.7L3 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M3 3.5V8h4.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
        images: '<rect x="3" y="5" width="14" height="12" rx="2" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M7 17v2a2 2 0 002 2h10a2 2 0 002-2V9a2 2 0 00-2-2h-2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/>',
        film: '<rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
        lyrics: '<path d="M4 6h16M4 11h12M4 16h8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M18 14v5a2 2 0 11-2-2c.7 0 1.4.3 2 .8V13l3-.8V17a2 2 0 11-2-2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
    };

    function svgIcon(name, extraClass) {
        const cls = extraClass ? ('cm-icon ' + extraClass) : 'cm-icon';
        return '<svg class="' + cls + '" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
    }

    function getFullscreenElement() {
        return document.fullscreenElement || document.webkitFullscreenElement || null;
    }

    function isFullscreenSupported() {
        return Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
    }

    function buildDom() {
        const root = document.createElement('div');
        root.id = 'cinematicMemories';
        root.className = 'cm-root';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-label', 'Cinematic Memories');
        root.dataset.stage = 'intro';

        const fsButtonHtml = isFullscreenSupported()
            ? '<button type="button" class="cm-btn-pill cm-fullscreen-btn" id="cmFullscreenBtn" aria-label="Toggle Fullscreen" title="Fullscreen">' +
              svgIcon('expand', 'cm-icon--sm') + '<span>Fullscreen</span></button>'
            : '';

        root.innerHTML =
            '<svg width="0" height="0" style="position:absolute;pointer-events:none;opacity:0" aria-hidden="true">' +
                '<defs>' +
                    '<clipPath id="cmFilmGateClip" clipPathUnits="objectBoundingBox">' +
                        '<path d="M 0.024,0.012 C 0.28,0.005 0.72,0.006 0.976,0.012 C 0.992,0.016 0.995,0.035 0.996,0.22 C 0.997,0.52 0.995,0.78 0.994,0.978 C 0.992,0.991 0.976,0.995 0.945,0.996 C 0.68,0.992 0.28,0.994 0.028,0.992 C 0.011,0.989 0.006,0.972 0.005,0.945 C 0.004,0.68 0.006,0.34 0.007,0.042 C 0.008,0.020 0.013,0.014 0.024,0.012 Z"/>' +
                    '</clipPath>' +
                '</defs>' +
            '</svg>' +

            '<!-- Atmospheric Film Overlays -->' +
            '<div class="cm-atmosphere" aria-hidden="true">' +
                '<div class="cm-light-leak"></div>' +
                '<div class="cm-vignette"></div>' +
                '<div class="cm-grain" id="cmGrainLayer"></div>' +
            '</div>' +

            '<!-- Stage A: Intro Screen -->' +
            '<section class="cm-stage-layer cm-intro is-active" id="cmIntro" aria-label="Intro">' +
                '<button type="button" class="cm-intro-close" id="cmIntroClose" aria-label="Exit to Album" title="Back to Album (Esc)">' +
                    svgIcon('close') +
                '</button>' +
                '<div class="cm-intro-content">' +
                    '<div class="cm-intro-hairline"></div>' +
                    '<h1 class="cm-intro-title">A Collection of Moments</h1>' +
                    '<p class="cm-intro-subtitle">Some moments never fade away.</p>' +
                    '<button type="button" class="cm-intro-btn" id="cmStartBtn">' +
                        '<span>Enter My Memories</span>' +
                        svgIcon('play', 'cm-icon--sm') +
                    '</button>' +
                '</div>' +
            '</section>' +

            '<!-- Stage B: Slideshow Presentation -->' +
            '<section class="cm-stage-layer cm-slideshow" id="cmSlideshow" aria-label="Slideshow">' +
                '<div class="cm-slide-slot" data-slot="0">' +
                    '<div class="cm-slide-backdrop-wrap"><img class="cm-slide-backdrop" src="" alt="" aria-hidden="true"></div>' +
                    '<div class="cm-slide-foreground">' +
                        '<div class="cm-film-strip">' +
                            '<div class="cm-film-sprocket-col" aria-hidden="true"><div class="cm-film-sprocket"></div></div>' +
                            '<div class="cm-film-gate">' +
                                '<img class="cm-slide-img" src="" alt="Memory">' +
                                '<div class="cm-film-gate-feather" aria-hidden="true"></div>' +
                            '</div>' +
                            '<div class="cm-film-edge-right" aria-hidden="true"></div>' +
                        '</div>' +
                        '<div class="cm-slide-fallback">' + svgIcon('film', 'cm-icon--lg') + '<span>Moment unavailable</span></div>' +
                    '</div>' +
                '</div>' +
                '<div class="cm-slide-slot" data-slot="1">' +
                    '<div class="cm-slide-backdrop-wrap"><img class="cm-slide-backdrop" src="" alt="" aria-hidden="true"></div>' +
                    '<div class="cm-slide-foreground">' +
                        '<div class="cm-film-strip">' +
                            '<div class="cm-film-sprocket-col" aria-hidden="true"><div class="cm-film-sprocket"></div></div>' +
                            '<div class="cm-film-gate">' +
                                '<img class="cm-slide-img" src="" alt="Memory">' +
                                '<div class="cm-film-gate-feather" aria-hidden="true"></div>' +
                            '</div>' +
                            '<div class="cm-film-edge-right" aria-hidden="true"></div>' +
                        '</div>' +
                        '<div class="cm-slide-fallback">' + svgIcon('film', 'cm-icon--lg') + '<span>Moment unavailable</span></div>' +
                    '</div>' +
                '</div>' +
                '<div class="cm-loader" id="cmLoader" aria-hidden="true">' +
                    '<span class="cm-loader-dot"></span><span class="cm-loader-dot"></span><span class="cm-loader-dot"></span>' +
                '</div>' +
                '<div class="cm-caption-layer"><p class="cm-caption-text" id="cmCaptionText"></p></div>' +
                '<div class="cm-lyrics-layer" id="cmLyricsLayer" aria-live="polite">' +
                    '<p class="cm-lyric-current" id="cmLyricCurrent"></p>' +
                '</div>' +
            '</section>' +

            '<!-- Stage C: Ending Screen -->' +
            '<section class="cm-stage-layer cm-ending" id="cmEnding" aria-label="Ending">' +
                '<div class="cm-ending-content">' +
                    '<div class="cm-ending-hairline"></div>' +
                    '<div class="cm-ending-lines">' +
                        '<p class="cm-ending-line">Every picture tells a story.</p>' +
                        '<p class="cm-ending-line">Every moment becomes a memory.</p>' +
                        '<p class="cm-ending-line">And every memory stays with us.</p>' +
                    '</div>' +
                    '<div class="cm-ending-actions">' +
                        '<button type="button" class="cm-ending-btn cm-ending-btn--primary" id="cmWatchAgainBtn">' +
                            svgIcon('replay', 'cm-icon--sm') +
                            '<span>WATCH AGAIN</span>' +
                        '</button>' +
                        '<button type="button" class="cm-ending-btn cm-ending-btn--secondary" id="cmBackAlbumBtn">' +
                            svgIcon('images', 'cm-icon--sm') +
                            '<span>BACK TO ALBUM</span>' +
                        '</button>' +
                    '</div>' +
                '</div>' +
            '</section>' +

            '<!-- Minimalist Playback Controls HUD -->' +
            '<div class="cm-hud" id="cmHud">' +
                '<div class="cm-hud-top">' +
                    '<div class="cm-hud-brand">' +
                        '<span class="cm-hud-title">Cinematic Memories</span>' +
                        '<span class="cm-hud-dot" aria-hidden="true"></span>' +
                        '<span class="cm-counter" id="cmCounter">01 / 01</span>' +
                    '</div>' +
                    '<div class="cm-hud-top-actions">' +
                        fsButtonHtml +
                        '<button type="button" class="cm-btn-pill" id="cmExitBtn" aria-label="Exit Slideshow" title="Exit (Esc)">' +
                            svgIcon('close', 'cm-icon--sm') + '<span>Exit</span>' +
                        '</button>' +
                    '</div>' +
                '</div>' +

                '<div class="cm-hud-bottom">' +
                    '<div class="cm-progress-wrap" id="cmProgressWrap" role="slider" aria-label="Slideshow progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">' +
                        '<div class="cm-progress-track">' +
                            '<div class="cm-progress-fill" id="cmProgressFill"></div>' +
                        '</div>' +
                    '</div>' +

                    '<div class="cm-controls-bar" id="cmControlsBar">' +
                        '<div class="cm-controls-group">' +
                            '<button type="button" class="cm-btn-icon" id="cmPrevBtn" aria-label="Previous Photo" title="Previous (Left Arrow)">' +
                                svgIcon('prev') +
                            '</button>' +
                            '<button type="button" class="cm-btn-icon cm-btn-icon--play" id="cmPlayPauseBtn" aria-label="Pause" title="Play / Pause (Space)">' +
                                svgIcon('pause') +
                            '</button>' +
                            '<button type="button" class="cm-btn-icon" id="cmNextBtn" aria-label="Next Photo" title="Next (Right Arrow)">' +
                                svgIcon('next') +
                            '</button>' +
                        '</div>' +

                        '<div class="cm-volume-group">' +
                            '<button type="button" class="cm-btn-icon" id="cmLyricsToggleBtn" aria-label="Lyrics On or Off" title="Lyrics On / Off (L)">' +
                                svgIcon('lyrics') +
                            '</button>' +
                            '<button type="button" class="cm-btn-icon" id="cmMusicToggleBtn" aria-label="Music On or Off" title="Music On / Off">' +
                                svgIcon('volumeHigh') +
                            '</button>' +
                            '<input type="range" class="cm-volume-slider" id="cmVolumeSlider" min="0" max="100" value="65" aria-label="Music Volume">' +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>';

        return root;
    }

    const controller = {
        isOpen: false,
        isClosing: false,
        config: null,
        slides: [],
        stage: 'intro',
        currentIndex: 0,
        activeSlot: 0,
        isPlaying: false,
        slideElapsed: 0,
        lastTickTime: null,
        rafId: null,
        loadRequestId: 0,
        loaderTimerId: null,
        hudTimerId: null,
        preloadTimerId: null,
        closeTimerId: null,
        endingTimerId: null,
        audioFadeRafId: null,
        isPointerInsideHud: false,
        isScrubbing: false,
        hudVisible: false,
        lastProgressAriaValue: -1,
        currentSlideRatio: 0,
        lyricAnim: null,
        touchStartX: 0,
        touchStartY: 0,
        touchIgnoreSwipe: false,
        didSwipe: false,
        prevBodyOverflow: '',

        // Audio & Lyrics state
        audio: null,
        trackedAudios: new Set(),
        audioSessionToken: 0,
        audioUnavailable: false,
        audioStarted: false,
        audioPausedBySlideshow: false,
        audioPausedByVisibility: false,
        syncedSlideDurationMs: 0,
        isMuted: false,
        volume: 0.65,
        currentAudioVolume: 0,
        lyrics: [],
        lyricsEnabled: true,
        activeLyricIndex: -2,
        activeKaraokeWords: [],
        lyricsRafId: null,

        // Preload window cache: src -> { img, status: 'loading' | 'ready' | 'error', width, height, promise }
        imageCache: new Map(),

        // DOM references
        root: null,
        els: {},

        // Bound global listeners
        boundKeyDown: null,
        boundFullscreenChange: null,
        boundVisibilityChange: null,
        boundPageHide: null,

        _isMobilePerfMode: function () {
            if (window.innerWidth <= 900) return true;
            return Boolean(window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches);
        },

        _trackAudio: function (aud) {
            if (!aud) return;
            if (!this.trackedAudios) {
                this.trackedAudios = new Set();
            }
            for (const existing of Array.from(this.trackedAudios)) {
                if (existing && existing !== aud) {
                    this._stopAudioElement(existing);
                }
            }
            this.trackedAudios.add(aud);
        },

        _stopAudioElement: function (aud) {
            if (!aud) return;
            try {
                aud.muted = true;
                aud.volume = 0;
                aud.pause();
                aud.onloadedmetadata = null;
                aud.onended = null;
                aud.onerror = null;
                aud.oncanplay = null;
                aud.removeAttribute('src');
                aud.load();
            } catch (err) {
                // Ignore audio teardown errors
            }
            if (this.trackedAudios) {
                this.trackedAudios.delete(aud);
            }
        },

        _forceStopAudio: function () {
            this.audioSessionToken += 1;
            this._stopAudioFade();

            const current = this.audio;
            this.audio = null;
            this.audioStarted = false;
            this.audioPausedBySlideshow = false;
            this.audioPausedByVisibility = false;
            this.currentAudioVolume = 0;

            if (current) {
                this._stopAudioElement(current);
            }
            if (this.trackedAudios && this.trackedAudios.size) {
                const leftover = Array.from(this.trackedAudios);
                for (let i = 0; i < leftover.length; i++) {
                    this._stopAudioElement(leftover[i]);
                }
                this.trackedAudios.clear();
            }
        },

        open: function () {
            if (this.isOpen) return;
            if (this.isClosing) {
                this._finalizeTeardown();
            }
            this._forceStopAudio();

            this.config = getConfig();
            this.slides = getSlides();
            if (!this.slides.length) {
                return;
            }

            this.isOpen = true;
            this.isClosing = false;
            this.stage = 'intro';
            this.currentIndex = 0;
            this.activeSlot = 0;
            this.isPlaying = false;
            this.slideElapsed = 0;
            this.lastTickTime = null;
            this.loadRequestId = 0;
            this.isPointerInsideHud = false;
            this.isScrubbing = false;
            this.hudVisible = false;
            this.lastProgressAriaValue = -1;
            this.currentSlideRatio = 0;
            this.volume = Math.max(0, Math.min(1, Number(this.config.defaultVolume) || 0.65));
            this.isMuted = false;
            this.audioUnavailable = false;
            this.audioStarted = false;
            this.audioPausedBySlideshow = false;
            this.audioPausedByVisibility = false;
            this.syncedSlideDurationMs = 0;
            this.currentAudioVolume = 0;
            this.lyrics = [];
            this.lyricsEnabled = this.config.lyricsEnabled !== false;
            this.activeLyricIndex = -2;
            this.activeKaraokeWords = [];
            this.lyricsRafId = null;

            this.prevBodyOverflow = document.body.style.overflow;
            document.body.style.overflow = 'hidden';

            this.root = buildDom();
            document.body.appendChild(this.root);
            this._cacheElements();
            this._applyGrainTexture();
            this._initAudio();
            this._initLyrics();
            this._bindRootEvents();
            this._bindGlobalEvents();
            this._syncVolumeUi();
            this._syncLyricsUi();
            this._syncCounter();

            // Force reflow before opening transition
            void this.root.offsetWidth;
            this.root.classList.add('is-open');

            // Preload first three photos quietly while visitor views Intro Screen
            this._preloadIndex(0);
            if (this.slides.length > 1) {
                this._preloadIndex(1);
            }
            if (this.slides.length > 2) {
                this._preloadIndex(2);
            }
        },

        close: function () {
            if (!this.isOpen || this.isClosing) return;
            this.isClosing = true;
            this.isOpen = false;
            this.isPlaying = false;

            // Stop and dispose music immediately on exit so mobile/Android never leaves orphaned playback
            this._forceStopAudio();
            this._stopLoop();
            this._stopLyricsLoop();
            this._clearTimers();
            this._unbindGlobalEvents();

            if (getFullscreenElement()) {
                try {
                    const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
                    if (typeof exitFs === 'function') {
                        Promise.resolve(exitFs.call(document)).catch(function () {});
                    }
                } catch (err) {
                    // Ignore fullscreen exit errors
                }
            }

            const self = this;
            const cleanupDelay = 450;

            if (this.root) {
                this.root.classList.add('is-closing');
                this.root.classList.remove('is-open');
            }

            this.closeTimerId = window.setTimeout(function () {
                self._finalizeTeardown();
            }, cleanupDelay);
        },

        _finalizeTeardown: function () {
            if (this.closeTimerId) {
                clearTimeout(this.closeTimerId);
                this.closeTimerId = null;
            }
            this._stopLoop();
            this._stopLyricsLoop();
            this._clearTimers();
            this._unbindGlobalEvents();
            this._forceStopAudio();

            this.imageCache.clear();

            if (this.root && this.root.parentNode) {
                this.root.parentNode.removeChild(this.root);
            }
            this.root = null;
            this.els = {};
            this.isClosing = false;
            this.isOpen = false;
            this.hudVisible = false;

            document.body.style.overflow = this.prevBodyOverflow || '';
        },

        _cacheElements: function () {
            const r = this.root;
            this.els = {
                grain: r.querySelector('#cmGrainLayer'),
                intro: r.querySelector('#cmIntro'),
                introClose: r.querySelector('#cmIntroClose'),
                startBtn: r.querySelector('#cmStartBtn'),
                slideshow: r.querySelector('#cmSlideshow'),
                slots: r.querySelectorAll('.cm-slide-slot'),
                loader: r.querySelector('#cmLoader'),
                caption: r.querySelector('#cmCaptionText'),
                lyricCurrent: r.querySelector('#cmLyricCurrent'),
                lyricsToggleBtn: r.querySelector('#cmLyricsToggleBtn'),
                ending: r.querySelector('#cmEnding'),
                watchAgainBtn: r.querySelector('#cmWatchAgainBtn'),
                backAlbumBtn: r.querySelector('#cmBackAlbumBtn'),
                hud: r.querySelector('#cmHud'),
                counter: r.querySelector('#cmCounter'),
                fullscreenBtn: r.querySelector('#cmFullscreenBtn'),
                exitBtn: r.querySelector('#cmExitBtn'),
                progressWrap: r.querySelector('#cmProgressWrap'),
                progressFill: r.querySelector('#cmProgressFill'),
                controlsBar: r.querySelector('#cmControlsBar'),
                prevBtn: r.querySelector('#cmPrevBtn'),
                playPauseBtn: r.querySelector('#cmPlayPauseBtn'),
                nextBtn: r.querySelector('#cmNextBtn'),
                musicToggleBtn: r.querySelector('#cmMusicToggleBtn'),
                volumeSlider: r.querySelector('#cmVolumeSlider')
            };
        },

        _applyGrainTexture: function () {
            const grainUrl = createGrainDataUrl();
            if (grainUrl && this.els.grain) {
                this.els.grain.style.backgroundImage = 'url("' + grainUrl + '")';
            }
        },

        _shouldSyncToMusic: function () {
            return Boolean(
                this.config &&
                this.config.syncSlidesToMusic !== false &&
                !this.config._hasExplicitSlideDuration
            );
        },

        _recomputeSyncDuration: function () {
            if (!this._shouldSyncToMusic() || !this.audio || !this.slides.length) {
                this.syncedSlideDurationMs = 0;
                return;
            }
            const dur = this.audio.duration;
            if (!Number.isFinite(dur) || dur <= 4) {
                this.syncedSlideDurationMs = 0;
                return;
            }
            const reserve = Math.min(Number(this.config.endingFadeReserveSec) || 2.0, dur * 0.12);
            const targetShowSec = Math.max(this.slides.length * 1.5, dur - reserve);
            this.syncedSlideDurationMs = (targetShowSec / this.slides.length) * 1000;
        },

        _getSlideDurationMs: function () {
            if (this._shouldSyncToMusic() && this.syncedSlideDurationMs > 0) {
                return this.syncedSlideDurationMs;
            }
            return this.config.slideDuration;
        },

        _isAudioClockActive: function () {
            return Boolean(
                this._shouldSyncToMusic() &&
                this.syncedSlideDurationMs > 0 &&
                this.audio &&
                !this.audioUnavailable &&
                this.audioStarted &&
                !this.audio.paused
            );
        },

        _initAudio: function () {
            const self = this;
            try {
                const audio = new Audio();
                audio.loop = !this._shouldSyncToMusic();
                audio.preload = 'auto';
                audio.volume = 0;
                audio.muted = false;

                audio.addEventListener('loadedmetadata', function () {
                    if (!self.isOpen || self.isClosing || audio !== self.audio) return;
                    self._recomputeSyncDuration();
                });

                audio.addEventListener('timeupdate', function () {
                    if (self.isOpen && !self.isClosing && audio === self.audio && self.stage === 'slideshow') {
                        self._syncLyrics();
                    }
                });

                audio.addEventListener('ended', function () {
                    if (self.isOpen && !self.isClosing && audio === self.audio && self.stage === 'slideshow' && self._shouldSyncToMusic()) {
                        self.enterEnding();
                    }
                });

                audio.addEventListener('error', function () {
                    if (!self.isOpen || self.isClosing || audio !== self.audio) return;
                    self.audioUnavailable = true;
                    self.audioStarted = false;
                    self.syncedSlideDurationMs = 0;
                    self._syncMusicUi();
                    self._syncLyrics();
                });

                audio.src = this.config.musicSrc;
                audio.load();
                this.audio = audio;
            } catch (err) {
                this.audioUnavailable = true;
                this.audio = null;
            }
            this._syncMusicUi();
        },

        _initLyrics: function () {
            const self = this;
            let raw = '';
            if (typeof this.config.lyrics === 'string') {
                raw = this.config.lyrics;
            } else if (typeof window.CINEMATIC_LYRICS === 'string') {
                raw = window.CINEMATIC_LYRICS;
            }
            this.lyrics = parseLrc(raw);
            this._syncLyricsUi();

            // Optionally load external .lrc file when running over HTTP(S)
            if (this.config.lyricsSrc && /^https?:/i.test(window.location.protocol)) {
                fetch(this.config.lyricsSrc)
                    .then(function (res) { return res.ok ? res.text() : ''; })
                    .then(function (txt) {
                        if (!self.isOpen || self.isClosing || !txt) return;
                        const parsed = parseLrc(txt);
                        if (parsed.length) {
                            self.lyrics = parsed;
                            self.activeLyricIndex = -2;
                            self._syncLyricsUi();
                            self._syncLyrics();
                        }
                    })
                    .catch(function () {});
            }
        },

        _startMusicWithFadeIn: function () {
            const self = this;
            if (!this.audio || this.audioUnavailable) {
                this._syncMusicUi();
                return;
            }

            try {
                this.audio.currentTime = 0;
            } catch (err) {
                // Ignore seek error if stream not ready yet
            }

            this._trackAudio(this.audio);
            const audioEl = this.audio;
            const sessionToken = this.audioSessionToken;

            this.currentAudioVolume = 0;
            this.audio.muted = Boolean(this.isMuted);
            try {
                this.audio.volume = 0;
            } catch (err) {
                // Ignore read-only volume on iOS Safari
            }

            const playPromise = this.audio.play();
            if (playPromise && typeof playPromise.then === 'function') {
                playPromise.then(function () {
                    if (!self.isOpen || self.isClosing || sessionToken !== self.audioSessionToken || audioEl !== self.audio) {
                        self._stopAudioElement(audioEl);
                        return;
                    }
                    self.audioStarted = true;
                    self.audioPausedBySlideshow = false;
                    self._recomputeSyncDuration();
                    const target = self.isMuted ? 0 : self.volume;
                    self._fadeAudioTo(target, self.config.musicFadeInMs);
                    self._syncMusicUi();
                }).catch(function () {
                    // Autoplay blocked or missing source
                    self.audioStarted = false;
                    self._syncMusicUi();
                });
            } else {
                this.audioStarted = true;
                this.audioPausedBySlideshow = false;
                this._recomputeSyncDuration();
                this._fadeAudioTo(this.isMuted ? 0 : this.volume, this.config.musicFadeInMs);
                this._syncMusicUi();
            }
        },

        _stopAudioFade: function () {
            if (this.audioFadeRafId) {
                cancelAnimationFrame(this.audioFadeRafId);
                this.audioFadeRafId = null;
            }
        },

        _fadeAudioTo: function (targetVol, durationMs, onComplete) {
            this._stopAudioFade();
            if (!this.audio || this.audioUnavailable) {
                if (typeof onComplete === 'function') onComplete();
                return;
            }

            const clampedTarget = Math.max(0, Math.min(1, targetVol));
            const startVol = this.currentAudioVolume;
            const delta = clampedTarget - startVol;

            if (durationMs <= 0 || Math.abs(delta) < 0.002) {
                this.currentAudioVolume = clampedTarget;
                try {
                    this.audio.volume = clampedTarget;
                } catch (err) {
                    // Ignore read-only volume
                }
                if (typeof onComplete === 'function') onComplete();
                return;
            }

            const self = this;
            const startTime = performance.now();
            const sessionToken = this.audioSessionToken;

            function step(now) {
                if (!self.audio || !self.isOpen || sessionToken !== self.audioSessionToken || (targetVol > 0 && self.isClosing)) {
                    self.audioFadeRafId = null;
                    return;
                }
                const t = Math.min(1, (now - startTime) / durationMs);
                // Smooth sine-in-out curve for gentle cinema fades
                const eased = 0.5 - 0.5 * Math.cos(Math.PI * t);
                const nextVol = Math.max(0, Math.min(1, startVol + delta * eased));
                self.currentAudioVolume = nextVol;

                try {
                    self.audio.volume = nextVol;
                } catch (err) {
                    // Ignore read-only volume
                }

                if (t < 1) {
                    self.audioFadeRafId = requestAnimationFrame(step);
                } else {
                    self.audioFadeRafId = null;
                    if (typeof onComplete === 'function') onComplete();
                }
            }

            this.audioFadeRafId = requestAnimationFrame(step);
        },

        _bindRootEvents: function () {
            const self = this;

            this.els.introClose.addEventListener('click', function (e) {
                e.stopPropagation();
                self.close();
            });

            this.els.startBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (self.stage !== 'intro') return;
                self.startSlideshow();
            });

            this.els.watchAgainBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (self.stage !== 'ending') return;
                self.startSlideshow();
            });

            this.els.backAlbumBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.close();
            });

            this.els.exitBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.close();
            });

            if (this.els.fullscreenBtn) {
                this.els.fullscreenBtn.addEventListener('click', function (e) {
                    e.stopPropagation();
                    self.toggleFullscreen();
                });
            }

            this.els.playPauseBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.togglePlayPause();
            });

            this.els.prevBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.prevSlide();
            });

            this.els.nextBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.nextSlide();
            });

            if (this.els.lyricsToggleBtn) {
                this.els.lyricsToggleBtn.addEventListener('click', function (e) {
                    e.stopPropagation();
                    self.toggleLyrics();
                });
            }

            this.els.musicToggleBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                self.toggleMusic();
            });

            this.els.volumeSlider.addEventListener('input', function (e) {
                e.stopPropagation();
                const val = Number(e.target.value) / 100;
                self.setVolume(val);
            });

            // Keep HUD visible while interacting with top bar, controls bar, or progress bar
            const topActions = this.root.querySelector('.cm-hud-top-actions');
            [this.els.controlsBar, topActions].forEach(function (zone) {
                if (!zone) return;
                zone.addEventListener('pointerenter', function () {
                    self.isPointerInsideHud = true;
                    self._showHud(false);
                });
                zone.addEventListener('pointerleave', function () {
                    self.isPointerInsideHud = false;
                    self._scheduleHudHide();
                });
            });

            // Interactive Progress Bar Scrubbing
            this.els.progressWrap.addEventListener('pointerdown', function (e) {
                e.stopPropagation();
                self.isScrubbing = true;
                self.isPointerInsideHud = true;
                self._scrubToClientX(e.clientX);
                if (typeof self.els.progressWrap.setPointerCapture === 'function') {
                    try {
                        self.els.progressWrap.setPointerCapture(e.pointerId);
                    } catch (err) {
                        // Ignore capture failures
                    }
                }
            });

            this.els.progressWrap.addEventListener('pointermove', function (e) {
                if (!self.isScrubbing) return;
                self._scrubToClientX(e.clientX);
            });

            this.els.progressWrap.addEventListener('pointerup', function (e) {
                if (!self.isScrubbing) return;
                self.isScrubbing = false;
                self.isPointerInsideHud = false;
                self._scrubToClientX(e.clientX);
                self._scheduleHudHide();
            });

            this.els.progressWrap.addEventListener('pointercancel', function () {
                self.isScrubbing = false;
                self.isPointerInsideHud = false;
                self._scheduleHudHide();
            });

            // Show controls on mouse move anywhere inside overlay during slideshow
            this.root.addEventListener('mousemove', function () {
                if (self.stage !== 'slideshow') return;
                self._showHud(true);
            });

            // Tap stage to reveal or toggle controls cleanly
            this.els.slideshow.addEventListener('click', function (e) {
                if (self.stage !== 'slideshow') return;
                if (self.didSwipe) {
                    self.didSwipe = false;
                    return;
                }
                if (e.target.closest('.cm-hud-top') || e.target.closest('.cm-hud-bottom')) {
                    return;
                }
                if (self.root.classList.contains('cm-hud-visible')) {
                    self._hideHud();
                } else {
                    self._showHud(true);
                }
            });

            // Mobile touch swipe navigation on slideshow
            this.els.slideshow.addEventListener('touchstart', function (e) {
                if (self.stage !== 'slideshow' || !e.changedTouches || !e.changedTouches.length) return;
                self.didSwipe = false;
                if (e.target.closest('.cm-hud-top') || e.target.closest('.cm-hud-bottom')) {
                    self.touchIgnoreSwipe = true;
                    return;
                }
                self.touchIgnoreSwipe = false;
                self.touchStartX = e.changedTouches[0].screenX;
                self.touchStartY = e.changedTouches[0].screenY;
            }, { passive: true });

            this.els.slideshow.addEventListener('touchend', function (e) {
                if (self.stage !== 'slideshow' || self.touchIgnoreSwipe || !e.changedTouches || !e.changedTouches.length) {
                    return;
                }
                const dx = e.changedTouches[0].screenX - self.touchStartX;
                const dy = e.changedTouches[0].screenY - self.touchStartY;
                if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.3) {
                    self.didSwipe = true;
                    if (dx < 0) {
                        self.nextSlide();
                    } else {
                        self.prevSlide();
                    }
                    self._showHud(true);
                }
            }, { passive: true });
        },

        _bindGlobalEvents: function () {
            const self = this;

            this.boundKeyDown = function (e) {
                if (!self.isOpen) return;

                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    self.close();
                    return;
                }

                if (self.stage === 'slideshow') {
                    if (e.code === 'Space' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        self.togglePlayPause();
                    } else if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        e.stopPropagation();
                        self.nextSlide();
                        self._showHud(true);
                    } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        e.stopPropagation();
                        self.prevSlide();
                        self._showHud(true);
                    } else if (e.key === 'l' || e.key === 'L') {
                        e.preventDefault();
                        e.stopPropagation();
                        self.toggleLyrics();
                        self._showHud(true);
                    }
                }
            };

            this.boundFullscreenChange = function () {
                self._syncFullscreenUi();
            };

            this.boundVisibilityChange = function () {
                if (document.hidden) {
                    self.lastTickTime = null;
                    if (self.audio && !self.audio.paused && !self.audioUnavailable) {
                        try {
                            self.audio.pause();
                            self.audioPausedByVisibility = true;
                        } catch (err) {
                            // Ignore pause failure on visibility change
                        }
                    }
                } else if (self.isOpen && !self.isClosing && self.stage === 'slideshow' && self.isPlaying) {
                    self.lastTickTime = performance.now();
                    if (self.audioPausedByVisibility) {
                        self.audioPausedByVisibility = false;
                        self._ensureAudioPlayingAndFade(self.isMuted ? 0 : self.volume, 240);
                    }
                }
            };

            this.boundPageHide = function () {
                self._forceStopAudio();
            };

            document.addEventListener('keydown', this.boundKeyDown, true);
            document.addEventListener('fullscreenchange', this.boundFullscreenChange);
            document.addEventListener('webkitfullscreenchange', this.boundFullscreenChange);
            document.addEventListener('visibilitychange', this.boundVisibilityChange);
            window.addEventListener('pagehide', this.boundPageHide);
            window.addEventListener('beforeunload', this.boundPageHide);
        },

        _unbindGlobalEvents: function () {
            if (this.boundKeyDown) {
                document.removeEventListener('keydown', this.boundKeyDown, true);
                this.boundKeyDown = null;
            }
            if (this.boundFullscreenChange) {
                document.removeEventListener('fullscreenchange', this.boundFullscreenChange);
                document.removeEventListener('webkitfullscreenchange', this.boundFullscreenChange);
                this.boundFullscreenChange = null;
            }
            if (this.boundVisibilityChange) {
                document.removeEventListener('visibilitychange', this.boundVisibilityChange);
                this.boundVisibilityChange = null;
            }
            if (this.boundPageHide) {
                window.removeEventListener('pagehide', this.boundPageHide);
                window.removeEventListener('beforeunload', this.boundPageHide);
                this.boundPageHide = null;
            }
        },

        _clearTimers: function () {
            if (this.loaderTimerId) {
                clearTimeout(this.loaderTimerId);
                this.loaderTimerId = null;
            }
            if (this.hudTimerId) {
                clearTimeout(this.hudTimerId);
                this.hudTimerId = null;
            }
            if (this.preloadTimerId) {
                clearTimeout(this.preloadTimerId);
                this.preloadTimerId = null;
            }
            if (this.endingTimerId) {
                clearTimeout(this.endingTimerId);
                this.endingTimerId = null;
            }
        },

        _setStage: function (nextStage) {
            this.stage = nextStage;
            this.root.dataset.stage = nextStage;

            this.els.intro.classList.toggle('is-active', nextStage === 'intro');
            this.els.slideshow.classList.toggle('is-active', nextStage === 'slideshow');
            this.els.ending.classList.toggle('is-active', nextStage === 'ending');

            if (nextStage !== 'slideshow') {
                this.hudVisible = false;
                this.root.classList.remove('cm-hud-visible', 'is-idle-playing');
            }
        },

        startSlideshow: function () {
            if (!this.isOpen || this.isClosing) return;

            if (this.endingTimerId) {
                clearTimeout(this.endingTimerId);
                this.endingTimerId = null;
            }

            if (this._isMobilePerfMode() && this.root) {
                const backdrops = this.root.querySelectorAll('.cm-slide-backdrop');
                for (let i = 0; i < backdrops.length; i++) {
                    backdrops[i].loading = 'lazy';
                }
            }

            // Reset slide slots cleanly before starting
            this.els.slots.forEach(function (slot) {
                slot.classList.remove('is-visible', 'is-outgoing', 'is-error');
            });

            this.isPlaying = true;
            this.audioPausedBySlideshow = false;
            this.audioPausedByVisibility = false;
            this.root.classList.remove('is-paused');
            this.activeLyricIndex = -2;
            this.activeKaraokeWords = [];
            this._syncPlayPauseUi();
            this._setStage('slideshow');

            this._startMusicWithFadeIn();
            this._startLyricsLoop();
            this._showHud(true);
            this.goToSlide(0, { seekAudio: false });
        },

        enterEnding: function () {
            if (!this.isOpen || this.isClosing || this.stage === 'ending') return;

            this.isPlaying = false;
            this._stopLoop();
            this._stopLyricsLoop();
            this._clearLyricsDisplay();
            this._hideLoader();
            if (this.hudTimerId) {
                clearTimeout(this.hudTimerId);
                this.hudTimerId = null;
            }

            // Slowly fade out the final photo and caption
            this.els.slots.forEach(function (slot) {
                if (slot.classList.contains('is-visible')) {
                    slot.classList.remove('is-visible');
                    slot.classList.add('is-outgoing');
                }
            });
            this._updateCaption('');

            // Gradually reduce background music volume
            const self = this;
            this._fadeAudioTo(0, this.config.musicFadeOutMs, function () {
                if (self.audio) {
                    self.audio.pause();
                }
                self.audioStarted = false;
            });

            // Let final image breathe as it fades into dark before ending screen emerges
            this.endingTimerId = window.setTimeout(function () {
                if (!self.isOpen || self.isClosing) return;
                self._setStage('ending');
            }, 900);
        },

        _renderSlideAsset: function (targetIndex, slide, asset) {
            const nextSlotIdx = this.activeSlot === 0 ? 1 : 0;
            const currentSlot = this.els.slots[this.activeSlot];
            const nextSlot = this.els.slots[nextSlotIdx];

            const mainImg = nextSlot.querySelector('.cm-slide-img');
            const backdropImg = nextSlot.querySelector('.cm-slide-backdrop');

            nextSlot.classList.remove('is-landscape', 'is-portrait', 'is-square', 'is-error', 'is-outgoing');

            if (asset.status === 'error') {
                nextSlot.classList.add('is-error');
                mainImg.removeAttribute('src');
                backdropImg.removeAttribute('src');
            } else {
                const ratio = asset.height ? (asset.width / asset.height) : 1;
                if (ratio > 1.08) {
                    nextSlot.classList.add('is-landscape');
                } else if (ratio < 0.92) {
                    nextSlot.classList.add('is-portrait');
                } else {
                    nextSlot.classList.add('is-square');
                }

                backdropImg.src = slide.src;
                mainImg.src = slide.src;
                mainImg.alt = slide.caption || ('Memory ' + (targetIndex + 1));

                // Reset and apply smooth Ken Burns preset without forced layout reflow
                KB_CLASSES.forEach(function (cls) {
                    mainImg.classList.remove(cls);
                });
                const kbClass = KB_CLASSES[targetIndex % KB_CLASSES.length];
                requestAnimationFrame(function () {
                    if (mainImg && mainImg.isConnected) {
                        mainImg.classList.add(kbClass);
                    }
                });
            }

            if (currentSlot !== nextSlot) {
                currentSlot.classList.remove('is-visible');
                currentSlot.classList.add('is-outgoing');
            }
            nextSlot.classList.add('is-visible');
            this.activeSlot = nextSlotIdx;

            if (slide.caption) {
                this._updateCaption(slide.caption);
            }

            if (this.isPlaying && this.stage === 'slideshow') {
                this._startLoop();
            }
        },

        goToSlide: function (index, options) {
            if (!this.isOpen || this.isClosing) return;

            if (index >= this.slides.length) {
                this.enterEnding();
                return;
            }

            const targetIndex = Math.max(0, Math.min(this.slides.length - 1, index));
            this.currentIndex = targetIndex;
            this.slideElapsed = 0;
            this.lastTickTime = null;
            this._stopLoop();

            if (options && options.seekAudio && this._shouldSyncToMusic() && this.syncedSlideDurationMs > 0 && this.audio && !this.audioUnavailable) {
                const targetTimeSec = (targetIndex * this._getSlideDurationMs()) / 1000;
                const safeMax = Number.isFinite(this.audio.duration) && this.audio.duration > 0.5
                    ? this.audio.duration - 0.3
                    : targetTimeSec;
                try {
                    this.audio.currentTime = Math.max(0, Math.min(targetTimeSec, safeMax));
                    this.activeLyricIndex = -2;
                    this._syncLyrics();
                } catch (err) {
                    // Ignore seek errors while stream metadata settles
                }
            }

            this._syncCounter();
            this._syncProgressBar(0);

            const slide = this.slides[targetIndex];
            const reqId = ++this.loadRequestId;
            const self = this;

            // Fade out previous caption first
            this._updateCaption('');

            // Preload upcoming slides in advance
            this._preloadAround(targetIndex);

            // Fast synchronous path if already cached & decoded (eliminates mobile delay)
            const cached = this.imageCache.get(slide.src);
            if (cached && (cached.status === 'ready' || cached.status === 'error')) {
                this._hideLoader();
                this._renderSlideAsset(targetIndex, slide, cached);
                return;
            }

            // Delayed loader only shows if image isn't ready quickly
            if (this.loaderTimerId) {
                clearTimeout(this.loaderTimerId);
            }
            this.loaderTimerId = window.setTimeout(function () {
                if (self.loadRequestId === reqId && self.els.loader) {
                    self.els.loader.classList.add('is-visible');
                }
            }, 250);

            this._loadSlideAsset(slide.src).then(function (asset) {
                if (!self.isOpen || self.isClosing || self.loadRequestId !== reqId) {
                    return;
                }
                self._hideLoader();
                self._renderSlideAsset(targetIndex, slide, asset);
            });
        },

        nextSlide: function () {
            if (this.stage !== 'slideshow') return;
            this.goToSlide(this.currentIndex + 1, { seekAudio: true });
        },

        prevSlide: function () {
            if (this.stage !== 'slideshow') return;
            if (this.currentIndex > 0) {
                this.goToSlide(this.currentIndex - 1, { seekAudio: true });
            } else {
                this.goToSlide(0, { seekAudio: true });
            }
        },

        togglePlayPause: function () {
            if (this.stage !== 'slideshow') return;
            this.isPlaying = !this.isPlaying;
            this.root.classList.toggle('is-paused', !this.isPlaying);
            this._syncPlayPauseUi();

            if (this.isPlaying) {
                if (this._shouldSyncToMusic() && this.audio && !this.audioUnavailable && this.audioPausedBySlideshow) {
                    this.audioPausedBySlideshow = false;
                    this._ensureAudioPlayingAndFade(this.isMuted ? 0 : this.volume, 260);
                }
                this.lastTickTime = performance.now();
                this._startLoop();
                this._showHud(true);
            } else {
                if (this._shouldSyncToMusic() && this.audio && !this.audioUnavailable && !this.audio.paused) {
                    this.audioPausedBySlideshow = true;
                    this._stopAudioFade();
                    this.audio.pause();
                    this._syncLyrics();
                }
                this._stopLoop();
                this._showHud(false);
            }
        },

        toggleMusic: function () {
            if (this.audioUnavailable || !this.audio) {
                this._syncMusicUi();
                return;
            }

            const self = this;
            if (this.isMuted) {
                this.isMuted = false;
                this.audio.muted = false;
                if (this.volume <= 0.01) {
                    this.volume = this.config.defaultVolume;
                }
                this._ensureAudioPlayingAndFade(this.volume, 380);
            } else {
                this.isMuted = true;
                this._fadeAudioTo(0, 320, function () {
                    if (self.audio && self.isMuted) {
                        self.audio.muted = true;
                    }
                });
            }
            this._syncVolumeUi();
            this._syncMusicUi();
            this._syncLyrics();
        },

        setVolume: function (newVolume) {
            const clamped = Math.max(0, Math.min(1, newVolume));
            this.volume = clamped;
            if (clamped > 0.005) {
                this.isMuted = false;
                if (this.audio) this.audio.muted = false;
                this._ensureAudioPlayingAndFade(clamped, 80);
            } else {
                this.isMuted = true;
                if (this.audio) this.audio.muted = true;
                this._fadeAudioTo(0, 80);
            }
            this._syncVolumeUi();
            this._syncMusicUi();
            this._syncLyrics();
        },

        toggleLyrics: function () {
            if (!this.lyrics.length) return;
            this.lyricsEnabled = !this.lyricsEnabled;
            this._syncLyricsUi();
            this._syncLyrics();
        },

        _startLyricsLoop: function () {
            // Lyric sync runs inside _startLoop when playing and via audio timeupdate events
            this._stopLyricsLoop();
        },

        _stopLyricsLoop: function () {
            if (this.lyricsRafId) {
                cancelAnimationFrame(this.lyricsRafId);
                this.lyricsRafId = null;
            }
        },

        _clearLyricsDisplay: function () {
            if (this.root) {
                this.root.classList.remove('has-active-lyric');
            }
            if (this.els.lyricCurrent) {
                this.els.lyricCurrent.textContent = '';
                this.els.lyricCurrent.classList.remove('is-entering');
            }
            this.activeLyricIndex = -2;
            this.activeKaraokeWords = [];
        },

        _renderKaraokeLine: function (item) {
            const el = this.els.lyricCurrent;
            if (!el) return;

            this.activeKaraokeWords = [];
            el.textContent = '';

            const words = item && item.words ? item.words : [];
            if (!words.length) {
                el.textContent = (item && item.text) ? item.text : '';
                return;
            }

            const frag = document.createDocumentFragment();
            for (let i = 0; i < words.length; i++) {
                if (i > 0) {
                    frag.appendChild(document.createTextNode(' '));
                }
                const wordData = words[i];
                const span = document.createElement('span');
                span.className = 'cm-lyric-word';
                span.setAttribute('data-word', wordData.text);
                span.textContent = wordData.text;
                frag.appendChild(span);

                this.activeKaraokeWords.push({
                    el: span,
                    startTime: wordData.startTime,
                    endTime: wordData.endTime,
                    state: 0,
                    lastPct: -1
                });
            }
            el.appendChild(frag);
        },

        _updateLyricKaraokeProgress: function (t) {
            const words = this.activeKaraokeWords;
            if (!words || !words.length) return;

            for (let i = 0; i < words.length; i++) {
                const w = words[i];
                let pct;
                if (t >= w.endTime) {
                    pct = 100;
                } else if (t <= w.startTime) {
                    pct = 0;
                } else {
                    pct = ((t - w.startTime) / Math.max(0.05, w.endTime - w.startTime)) * 100;
                }

                const nextState = pct >= 100 ? 2 : (pct > 0 ? 1 : 0);
                if (nextState === 2) {
                    if (w.state !== 2) {
                        w.state = 2;
                        w.el.classList.add('is-sung');
                        w.el.classList.remove('is-filling');
                        w.el.style.removeProperty('--wp');
                    }
                } else if (nextState === 0) {
                    if (w.state !== 0) {
                        w.state = 0;
                        w.el.classList.remove('is-sung', 'is-filling');
                        w.el.style.removeProperty('--wp');
                    }
                } else {
                    if (w.state !== 1) {
                        w.state = 1;
                        w.el.classList.remove('is-sung');
                        w.el.classList.add('is-filling');
                    }
                    const rounded = Math.round(pct * 2) / 2;
                    if (w.lastPct !== rounded) {
                        w.lastPct = rounded;
                        w.el.style.setProperty('--wp', rounded.toFixed(1) + '%');
                    }
                }
            }
        },

        _syncLyrics: function () {
            if (!this.root || !this.els.lyricCurrent) return;

            const shouldShow =
                this.stage === 'slideshow' &&
                this.lyricsEnabled &&
                this.lyrics.length > 0 &&
                this.audio &&
                !this.audioUnavailable &&
                !this.audio.paused &&
                !this.isMuted &&
                this.volume > 0.005;

            if (!shouldShow) {
                if (this.activeLyricIndex !== -2) {
                    this._clearLyricsDisplay();
                }
                return;
            }

            const offset = Number(this.config.lyricsOffsetSec) || 0;
            const t = (this.audio.currentTime || 0) + offset;
            let idx = -1;
            for (let i = this.lyrics.length - 1; i >= 0; i--) {
                if (this.lyrics[i].time <= t) {
                    idx = i;
                    break;
                }
            }

            if (idx === this.activeLyricIndex) {
                if (idx >= 0 && this.lyrics[idx].text) {
                    this._updateLyricKaraokeProgress(t);
                }
                return;
            }
            this.activeLyricIndex = idx;

            if (idx < 0 || !this.lyrics[idx].text) {
                this.root.classList.remove('has-active-lyric');
                this.els.lyricCurrent.textContent = '';
                this.els.lyricCurrent.classList.remove('is-entering');
                this.activeKaraokeWords = [];
                return;
            }

            const currentItem = this.lyrics[idx];
            const el = this.els.lyricCurrent;
            if (this.lyricAnim) {
                try {
                    this.lyricAnim.cancel();
                } catch (err) {
                    // Ignore cancelled animation error
                }
                this.lyricAnim = null;
            }
            this._renderKaraokeLine(currentItem);
            this._updateLyricKaraokeProgress(t);

            if (typeof el.animate === 'function') {
                const keyframes = this._isMobilePerfMode()
                    ? [{ opacity: 0.25 }, { opacity: 1 }]
                    : [
                        { opacity: 0.2, transform: 'translate3d(0, 4px, 0)' },
                        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                    ];
                this.lyricAnim = el.animate(keyframes, {
                    duration: this._isMobilePerfMode() ? 200 : 280,
                    easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
                });
            }
            this.root.classList.add('has-active-lyric');
        },

        _syncLyricsUi: function () {
            const btn = this.els.lyricsToggleBtn;
            if (!btn) return;
            if (!this.lyrics.length) {
                btn.style.display = 'none';
                return;
            }
            btn.style.display = '';
            btn.classList.toggle('cm-btn-icon--inactive', !this.lyricsEnabled);
            btn.classList.toggle('cm-btn-icon--lyrics-on', this.lyricsEnabled);
            btn.setAttribute('title', this.lyricsEnabled ? 'Lyrics On (Click or press L to hide)' : 'Lyrics Off (Click or press L to show)');
        },

        _ensureAudioPlayingAndFade: function (targetVol, fadeMs) {
            if (!this.audio || this.audioUnavailable || !this.isOpen || this.isClosing) return;
            this._trackAudio(this.audio);
            const self = this;
            const audioEl = this.audio;
            const sessionToken = this.audioSessionToken;

            if (this.audio.paused) {
                const p = this.audio.play();
                if (p && typeof p.then === 'function') {
                    p.then(function () {
                        if (!self.isOpen || self.isClosing || sessionToken !== self.audioSessionToken || audioEl !== self.audio) {
                            self._stopAudioElement(audioEl);
                            return;
                        }
                        self.audioStarted = true;
                        self._fadeAudioTo(targetVol, fadeMs);
                        self._syncMusicUi();
                    }).catch(function () {
                        if (!self.isOpen || self.isClosing || sessionToken !== self.audioSessionToken) return;
                        self.audioStarted = false;
                        self._syncMusicUi();
                    });
                    return;
                }
                this.audioStarted = true;
            }
            this._fadeAudioTo(targetVol, fadeMs);
        },

        toggleFullscreen: function () {
            if (!this.root || !isFullscreenSupported()) return;

            if (getFullscreenElement()) {
                const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
                if (typeof exitFs === 'function') {
                    Promise.resolve(exitFs.call(document)).catch(function () {});
                }
            } else {
                const reqFs = this.root.requestFullscreen || this.root.webkitRequestFullscreen;
                if (typeof reqFs === 'function') {
                    Promise.resolve(reqFs.call(this.root)).catch(function () {});
                }
            }
        },

        _scrubToClientX: function (clientX) {
            if (!this.els.progressWrap || !this.slides.length) return;
            const rect = this.els.progressWrap.getBoundingClientRect();
            if (!rect.width) return;
            const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / rect.width));
            const targetIdx = Math.min(this.slides.length - 1, Math.floor(ratio * this.slides.length));
            if (targetIdx !== this.currentIndex) {
                this.goToSlide(targetIdx, { seekAudio: true });
            }
        },

        _startLoop: function () {
            this._stopLoop();
            if (!this.isPlaying || this.stage !== 'slideshow') return;

            const self = this;
            this.lastTickTime = performance.now();

            function tick(now) {
                if (!self.isOpen || self.isClosing || !self.isPlaying || self.stage !== 'slideshow') {
                    self.rafId = null;
                    return;
                }

                if (!document.hidden) {
                    if (self._isAudioClockActive()) {
                        const audioSec = self.audio.currentTime || 0;
                        const perSlideSec = self._getSlideDurationMs() / 1000;
                        const totalSyncSec = self.slides.length * perSlideSec;

                        if (audioSec >= totalSyncSec || self.audio.ended) {
                            self.rafId = null;
                            self.enterEnding();
                            return;
                        }

                        const targetIdx = Math.min(self.slides.length - 1, Math.floor(audioSec / perSlideSec));
                        if (targetIdx > self.currentIndex) {
                            self.rafId = null;
                            self.goToSlide(targetIdx, { seekAudio: false });
                            return;
                        }

                        const slideRatio = Math.min(1, Math.max(0, (audioSec - self.currentIndex * perSlideSec) / perSlideSec));
                        self._syncProgressBar(slideRatio);
                    } else {
                        const prev = self.lastTickTime || now;
                        const dt = Math.min(Math.max(0, now - prev), 100);
                        self.slideElapsed += dt;

                        const activeSlotEl = self.els.slots[self.activeSlot];
                        const isErrorSlide = activeSlotEl && activeSlotEl.classList.contains('is-error');
                        const duration = isErrorSlide ? 2500 : self._getSlideDurationMs();
                        const slideRatio = Math.min(1, self.slideElapsed / duration);

                        self._syncProgressBar(slideRatio);

                        if (self.slideElapsed >= duration) {
                            self.rafId = null;
                            self.goToSlide(self.currentIndex + 1, { seekAudio: false });
                            return;
                        }
                    }
                    self._syncLyrics();
                }

                self.lastTickTime = now;
                self.rafId = requestAnimationFrame(tick);
            }

            this.rafId = requestAnimationFrame(tick);
        },

        _stopLoop: function () {
            if (this.rafId) {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
            }
        },

        _loadSlideAsset: function (src) {
            const cached = this.imageCache.get(src);
            if (cached) {
                return cached.promise;
            }

            const entry = {
                img: null,
                status: 'loading',
                width: 0,
                height: 0,
                promise: null
            };

            entry.promise = new Promise(function (resolve) {
                const img = new Image();
                entry.img = img;

                function finishReady() {
                    entry.status = 'ready';
                    entry.width = img.naturalWidth || 0;
                    entry.height = img.naturalHeight || 0;
                    resolve(entry);
                }

                img.onload = function () {
                    if (typeof img.decode === 'function') {
                        img.decode().then(finishReady).catch(finishReady);
                    } else {
                        finishReady();
                    }
                };

                img.onerror = function () {
                    entry.status = 'error';
                    resolve(entry);
                };

                img.src = src;
            });

            this.imageCache.set(src, entry);
            return entry.promise;
        },

        _preloadIndex: function (index) {
            if (index < 0 || index >= this.slides.length) return Promise.resolve(null);
            return this._loadSlideAsset(this.slides[index].src);
        },

        _preloadAround: function (index) {
            const isMobile = this._isMobilePerfMode();
            const lookAhead = isMobile ? 1 : 2;

            // Keep cache focused on nearby window to conserve mobile & desktop RAM
            const keepSrcs = new Set();
            for (let i = Math.max(0, index - 1); i <= Math.min(this.slides.length - 1, index + lookAhead); i++) {
                keepSrcs.add(this.slides[i].src);
            }
            for (const key of this.imageCache.keys()) {
                if (!keepSrcs.has(key)) {
                    this.imageCache.delete(key);
                }
            }

            if (this.preloadTimerId) {
                clearTimeout(this.preloadTimerId);
                this.preloadTimerId = null;
            }

            // Defer preloading until after crossfade starts so mobile decoders do not stutter
            const self = this;
            this.preloadTimerId = window.setTimeout(function () {
                self.preloadTimerId = null;
                if (!self.isOpen || self.isClosing) return;

                self._preloadIndex(index + 1).then(function () {
                    if (!isMobile && self.isOpen && !self.isClosing && self.currentIndex === index) {
                        self._preloadIndex(index + 2);
                    }
                });
            }, isMobile ? 380 : 180);
        },

        _hideLoader: function () {
            if (this.loaderTimerId) {
                clearTimeout(this.loaderTimerId);
                this.loaderTimerId = null;
            }
            if (this.els.loader) {
                this.els.loader.classList.remove('is-visible');
            }
        },

        _updateCaption: function (text) {
            const el = this.els.caption;
            if (!el) return;
            if (!text) {
                el.classList.remove('is-visible');
                el.textContent = '';
                return;
            }
            el.textContent = text;
            void el.offsetWidth;
            el.classList.add('is-visible');
        },

        _showHud: function (autoHide) {
            if (!this.root || this.stage !== 'slideshow') return;
            this.hudVisible = true;
            this.root.classList.add('cm-hud-visible');
            this.root.classList.remove('is-idle-playing');
            this._syncProgressBar(this.currentSlideRatio || 0, true);

            if (this.hudTimerId) {
                clearTimeout(this.hudTimerId);
                this.hudTimerId = null;
            }

            if (autoHide && this.isPlaying && !this.isPointerInsideHud && !this.isScrubbing) {
                this._scheduleHudHide();
            }
        },

        _scheduleHudHide: function () {
            if (this.hudTimerId) {
                clearTimeout(this.hudTimerId);
                this.hudTimerId = null;
            }
            if (!this.isPlaying || this.isPointerInsideHud || this.isScrubbing || this.stage !== 'slideshow') {
                return;
            }

            const self = this;
            this.hudTimerId = window.setTimeout(function () {
                self._hideHud();
            }, this.config.hudAutoHideMs);
        },

        _hideHud: function () {
            if (this.hudTimerId) {
                clearTimeout(this.hudTimerId);
                this.hudTimerId = null;
            }
            if (!this.root || this.isPointerInsideHud || this.isScrubbing) return;
            this.hudVisible = false;
            this.root.classList.remove('cm-hud-visible');
            if (this.isPlaying && this.stage === 'slideshow') {
                this.root.classList.add('is-idle-playing');
            }
        },

        _syncCounter: function () {
            if (!this.els.counter) return;
            const total = this.slides.length;
            const current = this.currentIndex + 1;
            this.els.counter.textContent = padTwo(current) + ' / ' + padTwo(total);
        },

        _syncProgressBar: function (slideRatio, force) {
            this.currentSlideRatio = slideRatio;
            if (!this.els.progressFill || !this.slides.length) return;
            if (!force && !this.hudVisible && !this.isScrubbing) return;

            const overallRatio = Math.max(0, Math.min(1, (this.currentIndex + slideRatio) / this.slides.length));
            this.els.progressFill.style.transform = 'scaleX(' + overallRatio.toFixed(4) + ')';

            if (this.els.progressWrap) {
                const rounded = Math.round(overallRatio * 100);
                if (rounded !== this.lastProgressAriaValue) {
                    this.lastProgressAriaValue = rounded;
                    this.els.progressWrap.setAttribute('aria-valuenow', String(rounded));
                }
            }
        },

        _syncPlayPauseUi: function () {
            const btn = this.els.playPauseBtn;
            if (!btn) return;
            if (this.isPlaying) {
                btn.setAttribute('aria-label', 'Pause');
                btn.innerHTML = svgIcon('pause');
            } else {
                btn.setAttribute('aria-label', 'Play');
                btn.innerHTML = svgIcon('play');
            }
        },

        _syncVolumeUi: function () {
            const slider = this.els.volumeSlider;
            if (!slider) return;
            const displayPct = this.isMuted ? 0 : Math.round(this.volume * 100);
            slider.value = String(displayPct);
            slider.style.setProperty('--cm-vol-pct', displayPct + '%');
        },

        _syncMusicUi: function () {
            const btn = this.els.musicToggleBtn;
            if (!btn) return;

            btn.classList.remove('cm-btn-icon--muted', 'is-unavailable');

            if (this.audioUnavailable) {
                btn.classList.add('cm-btn-icon--muted', 'is-unavailable');
                btn.setAttribute('title', 'Background music file not found (assets/music/background.mp3)');
                btn.innerHTML = svgIcon('volumeMuted');
                if (this.els.volumeSlider) {
                    this.els.volumeSlider.disabled = true;
                }
                return;
            }

            if (this.els.volumeSlider) {
                this.els.volumeSlider.disabled = false;
            }

            if (this.isMuted || this.volume <= 0.005) {
                btn.classList.add('cm-btn-icon--muted');
                btn.setAttribute('title', 'Music Off (Click to Unmute)');
                btn.innerHTML = svgIcon('volumeMuted');
            } else if (this.volume < 0.45) {
                btn.setAttribute('title', 'Music On (Click to Mute)');
                btn.innerHTML = svgIcon('volumeLow');
            } else {
                btn.setAttribute('title', 'Music On (Click to Mute)');
                btn.innerHTML = svgIcon('volumeHigh');
            }
        },

        _syncFullscreenUi: function () {
            const btn = this.els.fullscreenBtn;
            if (!btn) return;
            const isFs = Boolean(getFullscreenElement());
            btn.innerHTML = svgIcon(isFs ? 'compress' : 'expand', 'cm-icon--sm') +
                '<span>' + (isFs ? 'Exit Fullscreen' : 'Fullscreen') + '</span>';
        }
    };

    window.CinematicMemories = controller;
    window.openCinematicMemories = function () {
        controller.open();
    };
    window.closeCinematicMemories = function () {
        controller.close();
    };
})();
