// --- PageEditor Plugin Registry ---
// Must be set up before the IIFE so third-party code can call registerBlockType
// before the editor initializes.
window.PageEditor = window.PageEditor || {};
PageEditor.blockTypes = {};

PageEditor.registerBlockType = function(name, config) {
    // config: { icon, label, defaults, renderPreview(block), renderEditor(block), initEditor(block), collectData(block) }
    PageEditor.blockTypes[name] = config;
};

(function($) {
    'use strict';

    // --- State ---
    var rows = [];
    var editingRowId = null;
    var editingColIndex = null;
    var editingBlockIndex = null;
    var editorJsInstance = null;
    var _idCounter = 1;
    var _slugManuallyEdited = false;
    // Work done in the block dialog reaches the page only when that dialog's
    // own save runs, so until then closing it discards everything typed.
    var _blockEditTouched = false;
    var _committingBlock = false;

    // --- Undo ---------------------------------------------------------------
    //
    // Everything the editor does was one way. A block dragged into the wrong
    // column, a section deleted, wording typed over — the only way back was to
    // do the reverse by hand, and for typing there was no reverse.
    //
    // Two stacks, because there are two things a person can be looking at: the
    // page and its blocks, or one imported section inside the dialog. Ctrl+Z
    // means "undo what I am looking at", so which stack answers depends on
    // whether the dialog is open.
    //
    // States are whole serialised snapshots. The editor's model is small (a
    // page of blocks, or one section's markup) and snapshots cannot drift out
    // of step with the model the way a list of inverse operations can.
    var HISTORY_LIMIT = 60;
    var HISTORY_MERGE_MS = 800;
    var _restoring = false;

    function newHistory() {
        return { past: [], future: [], last: null, at: 0 };
    }
    var _pageHistory = newHistory();
    var _blockHistory = newHistory();

    /**
     * Record that something changed, keeping the state as it was before.
     *
     * Typing arrives as a change every couple of hundred milliseconds. Each one
     * as its own step would mean tapping Ctrl+Z once per letter, so changes
     * that follow closely on the last are folded into it: what is kept is the
     * state from before the burst started, which is where Ctrl+Z should land.
     */
    function noteHistory(store, state) {
        if (_restoring || state === null) return;

        // The opening state is timestamped as long ago on purpose: it is not an
        // edit, so the first real change must never be folded into it. Dated to
        // now instead, a section changed within a moment of being opened had
        // nothing to go back to.
        if (store.last === null) { store.last = state; store.at = 0; return; }
        if (state === store.last) return;

        var now = Date.now();
        if (now - store.at >= HISTORY_MERGE_MS) {
            store.past.push(store.last);
            if (store.past.length > HISTORY_LIMIT) store.past.shift();
        }
        // Any fresh change makes whatever was undone unreachable again.
        store.future.length = 0;
        store.last = state;
        store.at = now;
    }

    function stepHistory(store, from, to, current, apply) {
        // A change still inside the merge window has not been pushed yet, and
        // without this the first Ctrl+Z would skip over it to the step before.
        if (store.last !== null && current !== store.last) {
            from.push(store.last);
            store.last = current;
        }
        if (!from.length) return false;

        to.push(current);
        var state = from.pop();
        store.last = state;
        store.at = 0;   // the next change starts a new step rather than merging
        apply(state);
        return true;
    }

    function undoHistory(store, current, apply) {
        return stepHistory(store, store.past, store.future, current, apply);
    }

    function redoHistory(store, current, apply) {
        return stepHistory(store, store.future, store.past, current, apply);
    }

    function uid() { return 'new_' + (_idCounter++); }

    // --- Config (set via window.PageEditorConfig from the view) ---
    function getUploadUrl() {
        return (window.PageEditorConfig && window.PageEditorConfig.uploadUrl)
            ? window.PageEditorConfig.uploadUrl
            : '/admin/pages/ckmedia';
    }

    function getMediaUrl() {
        return (window.PageEditorConfig && window.PageEditorConfig.mediaUrl)
            ? window.PageEditorConfig.mediaUrl
            : '/admin/media';
    }

    function getMediaUploadUrl() {
        return (window.PageEditorConfig && window.PageEditorConfig.mediaUploadUrl)
            ? window.PageEditorConfig.mediaUploadUrl
            : '/admin/media/media';
    }

    function getLinkSuggestUrl() {
        return (window.PageEditorConfig && window.PageEditorConfig.linkSuggestUrl)
            ? window.PageEditorConfig.linkSuggestUrl
            : '/admin/link-suggest';
    }

    // --- Link boxes -------------------------------------------------------
    //
    // Every box that takes a link took a typed address and nothing else, so
    // pointing a button at a page of your own meant knowing its slug by heart.
    // Getting it wrong is invisible: the editor shows the address you typed
    // and the visitor gets a 404.
    //
    // So: type a few letters of the TITLE and the pages, articles and topics
    // that match are offered. It suggests, it does not constrain — the box is
    // an ordinary text input the whole time, because most of what goes in one
    // (another site, an anchor, a mailto:) is not something this could list.
    var _linkSuggest = { box: null, input: null, items: [], active: -1, timer: null, seq: 0 };

    function closeLinkSuggest() {
        if (_linkSuggest.box) { _linkSuggest.box.remove(); }
        _linkSuggest.box = null;
        _linkSuggest.input = null;
        _linkSuggest.items = [];
        _linkSuggest.active = -1;
    }

    function linkSuggestKindLabel(kind) {
        return { page: 'Page', article: 'Article', topic: 'Topic', 'built-in': '' }[kind] || '';
    }

    function drawLinkSuggest(input, results) {
        closeLinkSuggest();
        if (!results.length) return;

        var box = document.createElement('div');
        box.className = 'vela-link-suggest';
        // Fixed and on the body: these boxes live inside a modal that scrolls
        // and clips, and a list positioned inside it was cut off at the edge
        // of the panel it was helping with.
        box.style.cssText = 'position:fixed;z-index:2147483000;background:#fff;' +
            'border:1px solid #dee2e6;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.14);' +
            'max-height:260px;overflow:auto;overscroll-behavior:contain;font-size:.85rem;';

        // Pressing anywhere in the list — its scrollbar included — must not
        // take the focus off the input, because losing it closes the list.
        // Dragging the scrollbar was therefore a way to dismiss the thing you
        // were trying to scroll.
        box.addEventListener('mousedown', function (e) { e.preventDefault(); });

        results.forEach(function (r, i) {
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'vela-link-suggest-item';
            row.dataset.index = String(i);
            row.style.cssText = 'display:block;width:100%;text-align:left;border:0;background:none;' +
                'padding:7px 10px;cursor:pointer;';
            var kind = linkSuggestKindLabel(r.kind);
            row.innerHTML =
                '<div style="display:flex;align-items:baseline;gap:6px;">' +
                    '<span style="font-weight:500;">' + escHtml(r.label) + '</span>' +
                    (kind ? '<span style="font-size:.7rem;text-transform:uppercase;letter-spacing:.04em;color:#adb5bd;">' + escHtml(kind) + '</span>' : '') +
                    (r.note ? '<span style="font-size:.7rem;color:#e8a53a;">' + escHtml(r.note) + '</span>' : '') +
                '</div>' +
                '<div style="color:#868e96;font-size:.75rem;overflow:hidden;text-overflow:ellipsis;">' + escHtml(r.url) + '</div>';
            box.appendChild(row);
        });

        document.body.appendChild(box);
        _linkSuggest.box = box;
        _linkSuggest.input = input;
        _linkSuggest.items = results;
        _linkSuggest.active = -1;
        positionLinkSuggest();
    }

    /**
     * Put the list under its input, or drop it if the input has gone.
     *
     * Worked out each time rather than once: the panel it sits in scrolls, and
     * a fixed box that stays where it was drawn ends up over something else.
     * Flips above the input where there is no room below, so a link box near
     * the foot of the dialog still gets a usable list.
     */
    function positionLinkSuggest() {
        var box = _linkSuggest.box;
        var input = _linkSuggest.input;
        if (!box || !input) return;

        var rect = input.getBoundingClientRect();

        // Scrolled out of the panel altogether: there is nothing left for the
        // list to belong to.
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
            closeLinkSuggest();
            return;
        }

        var height = box.offsetHeight;
        var below = window.innerHeight - rect.bottom - 8;
        var above = rect.top - 8;
        var flip = below < Math.min(height, 160) && above > below;

        box.style.width = Math.round(Math.max(rect.width, 240)) + 'px';
        box.style.left = Math.round(rect.left) + 'px';
        box.style.maxHeight = Math.round(Math.max(120, Math.min(260, flip ? above : below))) + 'px';
        box.style.top = flip
            ? Math.round(Math.max(4, rect.top - Math.min(height, above) - 4)) + 'px'
            : Math.round(rect.bottom + 4) + 'px';
    }

    function highlightLinkSuggest(next) {
        if (!_linkSuggest.box) return;
        var rows = _linkSuggest.box.children;
        if (!rows.length) return;
        if (_linkSuggest.active > -1 && rows[_linkSuggest.active]) {
            rows[_linkSuggest.active].style.background = 'none';
        }
        _linkSuggest.active = (next + rows.length) % rows.length;
        rows[_linkSuggest.active].style.background = '#eef1f7';
        rows[_linkSuggest.active].scrollIntoView({ block: 'nearest' });
    }

    function takeLinkSuggestion(index) {
        var chosen = _linkSuggest.items[index];
        var input = _linkSuggest.input;
        if (!chosen || !input) return;

        input.value = chosen.url;
        closeLinkSuggest();
        // The field's own listeners are what write the value into the block,
        // and setting .value fires none of them.
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.focus();
    }

    function askForLinkSuggestions(input) {
        var query = (input.value || '').trim();

        // Something already addressed is not a title being looked up. Nobody
        // types "https://" hoping for a list of their own pages.
        if (/^(https?:)?\/\//i.test(query) || /^(mailto|tel):/i.test(query) || query.charAt(0) === '#') {
            closeLinkSuggest();
            return;
        }

        var mine = ++_linkSuggest.seq;

        fetch(getLinkSuggestUrl() + '?q=' + encodeURIComponent(query), {
            headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin'
        })
            .then(function (r) { return r.ok ? r.json() : { results: [] }; })
            .then(function (data) {
                // An answer to a query two keystrokes ago must not replace the
                // list for the one being typed now.
                if (mine !== _linkSuggest.seq) return;
                if (document.activeElement !== input) return;
                drawLinkSuggest(input, (data && data.results) || []);
            })
            .catch(function () { /* no suggestions is a fine outcome; the box still takes typing */ });
    }

    var LINK_INPUT_SELECTOR = '.vela-field-href, .vela-link-input';

    function bindLinkSuggest() {
        $(document)
            .on('focus input', LINK_INPUT_SELECTOR, function () {
                var input = this;
                clearTimeout(_linkSuggest.timer);
                _linkSuggest.timer = setTimeout(function () { askForLinkSuggestions(input); }, 180);
            })

            // mousedown, not click: the input blurs first and a blur that
            // closed the list took the row out from under the pointer.
            .on('mousedown', '.vela-link-suggest-item', function (e) {
                e.preventDefault();
                takeLinkSuggestion(parseInt(this.dataset.index, 10));
            })
            .on('blur', LINK_INPUT_SELECTOR, function () {
                setTimeout(closeLinkSuggest, 120);
            });

        // Capture phase, natively, rather than a delegated keydown on the
        // document: these boxes live inside a modal that stops Enter and the
        // arrow keys before they get that far, so a delegated handler saw
        // neither and the list could only be used with the mouse.
        document.addEventListener('keydown', function (e) {
            if (!_linkSuggest.box || !_linkSuggest.input) return;
            if (e.target !== _linkSuggest.input) return;

            if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); highlightLinkSuggest(_linkSuggest.active + 1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); highlightLinkSuggest(_linkSuggest.active - 1); }
            else if (e.key === 'Enter' && _linkSuggest.active > -1) { e.preventDefault(); e.stopPropagation(); takeLinkSuggestion(_linkSuggest.active); }
            else if (e.key === 'Escape') { e.stopPropagation(); closeLinkSuggest(); }
        }, true);

        // The list is on the body at fixed coordinates, so it does not travel
        // with whatever it was anchored to — it is moved back under its input
        // instead of being thrown away, which is what a scroll used to do.
        //
        // Capture phase, because the scrolling happens inside the dialog and
        // never reaches the window by bubbling. That is also why the list's
        // OWN scrolling has to be excluded: a wheel over the list is a scroll
        // event like any other, so scrolling the suggestions dismissed them —
        // which is exactly what somebody reaching for the fourth one does.
        window.addEventListener('scroll', function (e) {
            if (_linkSuggest.box && e.target instanceof Node && _linkSuggest.box.contains(e.target)) return;
            positionLinkSuggest();
        }, true);
        window.addEventListener('resize', positionLinkSuggest);
    }

    // --- Helper ---
    // Image URL field with a media-library picker, live thumbnail and a clear button.
    function imageField(id, label, value) {
        value = value || '';
        return '<div class="form-group"><label>' + label + '</label>' +
            '<div class="input-group">' +
            '<input type="text" class="form-control media-field-input" id="' + id + '" value="' + escHtml(value) + '" placeholder="Pick from the media library or paste a URL">' +
            '<div class="input-group-append">' +
            '<button type="button" class="btn btn-outline-primary browse-media-field" title="Media Library"><i class="fas fa-images mr-1"></i> Choose Image</button>' +
            '<button type="button" class="btn btn-outline-secondary clear-media-field" title="Remove image"><i class="fas fa-times"></i></button>' +
            '</div></div>' +
            '<div class="media-field-preview mt-2"' + (value ? '' : ' style="display:none;"') + '>' +
            '<img src="' + (value ? escHtml(value) : '') + '" style="max-height:80px;border-radius:4px;border:1px solid #e5e7eb;">' +
            '</div></div>';
    }

    function escHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // What a <input type="color"> can actually be set to.
    //
    // These fields are paired: a swatch and a text box, and the text box is
    // what gets saved. A stored value the swatch cannot represent — the
    // gradient an AI build writes, a named colour, an rgba() — was being put
    // into it anyway. The browser refuses it, logs "does not conform to the
    // required format", and shows black; the value looks lost, and one nudge
    // of the swatch really does overwrite it. The text box still carries the
    // real value, so the swatch just needs a colour it can show.
    function swatchValue(value, fallback) {
        var v = String(value || '');
        if (/^#[0-9a-fA-F]{6}$/.test(v)) return v;
        // A token has a colour too — the one the default theme paints it. The
        // picker showing white next to a chip reading "Accent" looks like the
        // choice did not take.
        var token = (window.VelaDesignPalette || []).filter(function (t) { return t.value === v; })[0];
        return token ? token.swatch : fallback;
    }

    // --- The site's own colours ------------------------------------------
    //
    // The palette's swatches are the colours the default theme paints each
    // token, fixed in PHP. The active theme paints them its own way — through
    // its layout's inline style, var() chains and the colours in Settings — so
    // Flowblox's "Accent" was a blue tile and a blue preview in the editor and
    // near-black on the site. Only a browser can resolve all of that, so the
    // site's home page is loaded out of sight, with scripts off, and each
    // token read back as the colour it computes to.

    var THEME_COLOURS_KEY = 'vela-theme-colours:';

    function applyThemeColours(colours) {
        var changed = false;
        (window.VelaDesignPalette || []).forEach(function (t) {
            var hex = colours[t.property];
            if (/^#[0-9a-f]{6}$/i.test(hex || '') && t.swatch !== hex) {
                t.swatch = hex;
                changed = true;
            }
        });
        return changed;
    }

    // Any colour a browser understands, as #rrggbb; null when it is not a
    // solid colour a swatch can show. Drawn to a pixel so oklch() and
    // color-mix() come out as plain sRGB too.
    function solidHex(css, ctx) {
        if (!css) return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = '#010203';
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        var d = ctx.getImageData(0, 0, 1, 1).data;
        if (d[3] < 255) return null;
        return '#' + [d[0], d[1], d[2]].map(function (n) { return ('0' + n.toString(16)).slice(-2); }).join('');
    }

    function loadThemeColours(redraw) {
        var cfg = window.PageEditorConfig || {};
        var palette = window.VelaDesignPalette || [];
        if (!cfg.siteUrl || !palette.length) return;
        var key = THEME_COLOURS_KEY + (cfg.themeKey || '');

        // Last time's reading first, so a second visit does not flash the
        // default colours; the fresh one below corrects it if it moved.
        try {
            var cached = JSON.parse(window.sessionStorage.getItem(key) || 'null');
            if (cached && applyThemeColours(cached)) redraw();
        } catch (e) {}

        var frame = document.createElement('iframe');
        // Same origin so it can be read; no allow-scripts, so the page's own
        // JavaScript and anything it would report never run.
        frame.setAttribute('sandbox', 'allow-same-origin');
        frame.setAttribute('aria-hidden', 'true');
        frame.tabIndex = -1;
        frame.style.cssText = 'position:absolute;left:-10000px;top:0;width:1280px;height:800px;border:0;visibility:hidden;';
        var done = false;
        var finish = function () {
            if (done) return;
            done = true;
            try {
                var doc = frame.contentDocument;
                if (!doc || !doc.body) return;
                var probe = doc.createElement('span');
                doc.body.appendChild(probe);
                var canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1;
                var ctx = canvas.getContext('2d', { willReadFrequently: true });
                var colours = {};
                palette.forEach(function (t) {
                    // Unset on this theme: keep the default, which is also
                    // what the block CSS falls back to.
                    probe.style.color = '';
                    probe.style.color = 'var(' + t.property + ', rgba(0, 0, 0, 0))';
                    var hex = solidHex(frame.contentWindow.getComputedStyle(probe).color, ctx);
                    if (hex) colours[t.property] = hex;
                });
                try { window.sessionStorage.setItem(key, JSON.stringify(colours)); } catch (e) {}
                if (applyThemeColours(colours)) redraw();
            } catch (e) {
                // Unreadable (another origin, a login wall): the defaults stay.
            } finally {
                frame.remove();
            }
        };
        frame.addEventListener('load', function () {
            // Stylesheets linked from the page have loaded by now.
            setTimeout(finish, 50);
        });
        setTimeout(function () { if (!done) { done = true; frame.remove(); } }, 15000);
        frame.src = cfg.siteUrl;
        document.body.appendChild(frame);
    }

    // --- Theme palette ---------------------------------------------------
    //
    // A colour picked here used to be stored as the hex it was on the day it
    // was picked. That is a value, not an intention: switch the site to a dark
    // theme and every row an author had styled by hand still says #ffffff, so
    // the pages they cared enough to style are the ones that break.
    //
    // A swatch stores `token:surface` instead, which the public side resolves
    // to the theme's own custom property. The freehand picker is still there —
    // sometimes a section really is meant to be that exact green.

    var TOKEN_PREFIX = 'token:';

    function palette(role) {
        var all = window.VelaDesignPalette || [];
        return all.filter(function (t) { return t.role === role || t.role === 'both'; });
    }

    function tokenLabel(value) {
        var found = (window.VelaDesignPalette || []).filter(function (t) { return t.value === value; })[0];
        return found ? found.label : null;
    }

    /**
     * The swatch row under a colour field. `target` is the id of the text
     * input holding the stored value — the swatches write into it, so the
     * existing save path needs no change.
     */
    function paletteStrip(target, role, current) {
        var tokens = palette(role);
        if (!tokens.length) return '';

        var chips = tokens.map(function (t) {
            var on = current === t.value;
            return '<button type="button" class="vela-token-chip' + (on ? ' is-on' : '') + '"' +
                ' data-token-target="' + target + '" data-token-value="' + escHtml(t.value) + '"' +
                ' title="' + escHtml(t.label) + '">' +
                '<span class="vela-token-dot" style="background:' + escHtml(t.swatch) + ';"></span>' +
                escHtml(t.label) + '</button>';
        }).join('');

        return '<div class="vela-token-strip">' + chips +
            '<span class="vela-token-hint">' +
            (tokenLabel(current) ? 'Follows the theme' : 'Or pick an exact colour') +
            '</span></div>';
    }

    $(document).on('click', '.vela-token-chip', function () {
        var $chip = $(this);
        var $input = $('#' + $chip.data('token-target'));
        var value = String($chip.data('token-value'));
        // Clicking the chip that is already on clears it, which is the only
        // way back to "no colour" without retyping.
        var next = $input.val() === value ? '' : value;
        $input.val(next).trigger('change');
        // The freehand picker sits beside the text field and reads it only when
        // the modal is drawn. Left alone it goes on showing white next to a lit
        // "Body text" chip, which reads as the choice not having taken.
        var $picker = $('#' + $chip.data('token-target').replace(/-text$/, ''));
        if ($picker.length) $picker.val(swatchValue(next, $picker.data('empty') || '#ffffff'));
        $chip.closest('.vela-token-strip').find('.vela-token-chip').removeClass('is-on');
        if (next) $chip.addClass('is-on');
        $chip.closest('.vela-token-strip').find('.vela-token-hint')
            .text(next ? 'Follows the theme' : 'Or pick an exact colour');
    });

    // --- Internal helpers used by built-in block types ---

    // EditorJS only keeps <b> and <i>. Text written from Markdown uses <strong> and <em>, which it
    // drops on save.
    function keepEmphasis(content) {
        return JSON.parse(JSON.stringify(content).replace(/<(\/?)strong\b/gi, '<$1b').replace(/<(\/?)em\b/gi, '<$1i'));
    }

    function initEditorJS(block) {
        if (editorJsInstance) { try { editorJsInstance.destroy(); } catch(e) {} editorJsInstance = null; }
        var csrf = document.querySelector('meta[name="csrf-token"]').getAttribute('content');
        var uploadUrl = getUploadUrl();
        var data = block.content && block.content.blocks ? keepEmphasis(block.content) : { blocks: [] };
        editorJsInstance = new EditorJS({
            holder: 'block-editorjs',
            data: data,
            // Rich text lives inside the editor instance rather than in a form
            // field, so this is the only place typing here announces itself.
            onChange: function() { _blockEditTouched = true; },
            tools: {
                header: { class: Header, inlineToolbar: true },
                image: {
                    class: ImageTool,
                    config: {
                        uploader: {
                            uploadByFile: function(file) {
                                var formData = new FormData();
                                formData.append('upload', file);
                                formData.append('crud_id', 0);
                                return fetch(uploadUrl, {
                                    method: 'POST',
                                    headers: { 'X-CSRF-TOKEN': csrf },
                                    body: formData
                                }).then(function(r) { return r.json(); }).then(function(resp) {
                                    if (resp && resp.url) return { success: 1, file: { url: resp.url } };
                                    return Promise.reject('Upload failed');
                                });
                            },
                            uploadByUrl: function(url) {
                                return Promise.resolve({ success: 1, file: { url: url } });
                            }
                        }
                    }
                },
                list: { class: List, inlineToolbar: true },
                checklist: { class: Checklist, inlineToolbar: true },
                quote: { class: Quote, inlineToolbar: true },
                warning: Warning,
                delimiter: Delimiter,
                table: { class: Table, inlineToolbar: true },
                embed: Embed,
                inlineCode: InlineCode,
                marker: Marker,
                underline: Underline
            }
        });
    }

    function initBlockImageDropzone() {
        var el = document.getElementById('block-image-dropzone');
        if (!el) return;
        var csrf = document.querySelector('meta[name="csrf-token"]').getAttribute('content');
        var uploadUrl = getUploadUrl();
        new Dropzone(el, {
            url: uploadUrl,
            maxFilesize: 20,
            acceptedFiles: '.jpeg,.jpg,.png,.gif,.webp',
            maxFiles: 1,
            addRemoveLinks: true,
            headers: { 'X-CSRF-TOKEN': csrf },
            paramName: 'upload',
            params: { crud_id: 0 },
            success: function(file, response) {
                if (response && response.url) {
                    $('#img-url').val(response.url);
                }
            },
            removedfile: function(file) {
                file.previewElement.remove();
                this.options.maxFiles = this.options.maxFiles + 1;
            },
            error: function(file, response) {
                var message = (typeof response === 'string') ? response : (response.errors ? response.errors.file : 'Upload failed');
                file.previewElement.classList.add('dz-error');
                var refs = file.previewElement.querySelectorAll('[data-dz-errormessage]');
                for (var i = 0; i < refs.length; i++) { refs[i].textContent = message; }
            }
        });
    }

    // --- Media Browser ---
    var _mediaBrowserCallback = null;
    var _mediaBrowserCursor = null;
    var _mediaBrowserLoading = false;
    var _mediaBrowserDone = false;

    var _mediaBrowserMulti = false;
    var _mediaBrowserMultiCallback = null;
    var _mediaBrowserSelected = [];

    function openMediaBrowser(callback) {
        // Every consumer of this writes the pick straight in with .val(), which
        // raises no input event, so a chosen image would not register as work
        // done and the dialog would close over it without a word.
        _mediaBrowserCallback = function(media) {
            _blockEditTouched = true;
            callback(media);
        };
        _mediaBrowserMulti = false;
        _mediaBrowserMultiCallback = null;
        _mediaBrowserSelected = [];
        _mediaBrowserCursor = null;
        _mediaBrowserDone = false;
        _mediaBrowserLoading = false;
        $('#media-browser-grid').empty().removeClass('multi-select');
        $('#media-browser-empty').hide();
        $('#media-browser-bulk-bar').remove();
        $('#media-browser-upload-status').remove();
        loadMediaBrowserPage();
        $('#media-browser-modal').modal('show');
    }

    function openMediaBrowserMulti(callback) {
        _mediaBrowserCallback = null;
        _mediaBrowserMulti = true;
        _mediaBrowserMultiCallback = callback;
        _mediaBrowserSelected = [];
        _mediaBrowserCursor = null;
        _mediaBrowserDone = false;
        _mediaBrowserLoading = false;
        $('#media-browser-grid').empty().addClass('multi-select');
        $('#media-browser-empty').hide();
        $('#media-browser-bulk-bar').remove();
        $('#media-browser-upload-status').remove();
        var $bar = $('<div id="media-browser-bulk-bar" style="padding:10px 15px;background:#f0f9ff;border-bottom:1px solid #bae6fd;display:flex;justify-content:space-between;align-items:center;">' +
            '<span style="color:#0369a1;font-size:0.9em;"><i class="fas fa-info-circle mr-1"></i> Click images to select, then add all at once.</span>' +
            '<button type="button" class="btn btn-sm btn-primary" id="media-browser-add-selected" disabled><i class="fas fa-plus mr-1"></i> Add <span id="bulk-count">0</span> Selected</button>' +
            '</div>');
        $('#media-browser-modal .modal-body').prepend($bar);
        loadMediaBrowserPage();
        $('#media-browser-modal').modal('show');
    }

    function loadMediaBrowserPage() {
        if (_mediaBrowserLoading || _mediaBrowserDone) return;
        _mediaBrowserLoading = true;
        $('#media-browser-loading').show();
        var url = getMediaUrl() + '?per_page=36';
        if (_mediaBrowserCursor) url += '&cursor=' + _mediaBrowserCursor;
        fetch(url, { headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' } })
            .then(function(r) { return r.json(); })
            .then(function(data) {
                if (data.data.length === 0 && !_mediaBrowserCursor) {
                    $('#media-browser-empty').show();
                }
                data.data.forEach(function(item) {
                    var thumb = item.preview || item.thumb || item.url;
                    var alt = (item.custom_properties && item.custom_properties.alt_text) || '';
                    var $el = $('<div class="media-browser-item">')
                        .attr('data-id', item.id)
                        .attr('data-url', item.url)
                        .attr('data-alt', alt)
                        .append($('<img>').attr('src', thumb).attr('alt', item.file_name).attr('loading', 'lazy'))
                        .append($('<div class="media-browser-name">').text(item.file_name));
                    $('#media-browser-grid').append($el);
                });
                _mediaBrowserCursor = data.next_cursor;
                if (!data.next_cursor) _mediaBrowserDone = true;
                _mediaBrowserLoading = false;
                $('#media-browser-loading').hide();
            });
    }

    window.PageEditor.openMediaBrowser = openMediaBrowser;

    // --- Video: a link and its settings, as a player address ---------------
    //
    // The same as VideoEmbed.php, which draws the page. The preview needs its
    // own copy because it answers as the form is changed; the two are held to
    // one table of cases, tests/fixtures/video-embeds.json, run from both
    // sides. The two regexes this replaces had each drifted: neither read the
    // time in a link copied at 1:30, and neither knew a Shorts link.

    var VIDEO_RATIOS = { '16:9': 56.25, '4:3': 75, '1:1': 100, '9:16': 177.7778 };
    var _videoFormTimer = null;
    var VIDEO_MAX_WIDTH = { '1:1': '720px', '9:16': '400px' };
    var VIDEO_DEFAULTS = {
        aspect_ratio: '16:9', start: null, end: null,
        autoplay: false, mute: false, loop: false, controls: true, privacy: true
    };

    // The same reading as VideoEmbed::seconds() — see there for why it takes
    // so many shapes and refuses the rest.
    var THAI_DIGITS = '๐๑๒๓๔๕๖๗๘๙';

    function videoSeconds(value) {
        if (value === null || value === undefined || value === '' || value === false) return null;
        if (typeof value === 'number') return value > 0 ? Math.floor(value) : null;

        value = String(value).trim().toLowerCase()
            .replace(/[๐-๙]/g, function(d) { return String(THAI_DIGITS.indexOf(d)); })
            .replace(/ชั่วโมง|ชม\.?/g, 'h')
            .replace(/วินาที|วิ\.?/g, 's')
            .replace(/นาที|น\./g, 'm')
            .replace(/\b(?:hours?|hrs?)\b/g, 'h')
            .replace(/\b(?:minutes?|mins?)\b/g, 'm')
            .replace(/\b(?:seconds?|secs?)\b/g, 's')
            .replace(/(\d)\s+(?=\d)/g, '$1:')
            .replace(/\s+/g, '');

        if (value === '') return null;
        var m, total;

        if (/^\d+$/.test(value)) return parseInt(value, 10) > 0 ? parseInt(value, 10) : null;

        if ((m = value.match(/^(\d+)[:.,](\d{2})(?:[:.,](\d{2}))?$/))) {
            if (m[3] !== undefined) {
                if (+m[2] >= 60 || +m[3] >= 60) return null;
                total = +m[1] * 3600 + +m[2] * 60 + +m[3];
            } else {
                if (+m[2] >= 60) return null;
                total = +m[1] * 60 + +m[2];
            }
            return total > 0 ? total : null;
        }

        if ((m = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/))) {
            var h = m[1] !== undefined ? +m[1] : null;
            var min = m[2] !== undefined ? +m[2] : null;
            var sec = m[3] !== undefined ? +m[3] : null;
            if ((h !== null && min !== null && min >= 60) || ((h !== null || min !== null) && sec !== null && sec >= 60)) return null;
            total = (h || 0) * 3600 + (min || 0) * 60 + (sec || 0);
            return total > 0 ? total : null;
        }

        return null;
    }

    function parseVideoLink(url) {
        url = String(url || '').trim();
        if (!url) return null;
        var time = url.match(/[?&#](?:t|start)=([0-9hms:]+)/i);
        var start = time ? videoSeconds(time[1]) : null;
        var m = url.match(/(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
        if (m) return { provider: 'youtube', id: m[1], start: start };
        m = url.match(/vimeo\.com\/(?:video\/|channels\/[^\/]+\/|groups\/[^\/]+\/videos\/)?(\d+)/);
        if (m) return { provider: 'vimeo', id: m[1], start: start };
        return null;
    }

    function videoFlag(value) {
        return value === true || value === 1 || value === '1' || value === 'true' || value === 'on' || value === 'yes';
    }

    function videoSettings(settings) {
        var out = {};
        Object.keys(VIDEO_DEFAULTS).forEach(function(key) {
            var given = settings ? settings[key] : undefined;
            // A null is "never set", not "off" — see VideoEmbed::settings().
            out[key] = (given === null || given === undefined || given === '') ? VIDEO_DEFAULTS[key] : given;
        });
        if (!VIDEO_RATIOS[out.aspect_ratio]) out.aspect_ratio = VIDEO_DEFAULTS.aspect_ratio;
        ['autoplay', 'mute', 'loop', 'controls', 'privacy'].forEach(function(flag) {
            out[flag] = videoFlag(out[flag]);
        });
        return out;
    }

    function videoQuery(pairs) {
        var parts = [];
        pairs.forEach(function(pair) {
            if (pair[1] !== null && pair[1] !== undefined) parts.push(pair[0] + '=' + encodeURIComponent(pair[1]));
        });
        return parts.length ? '?' + parts.join('&') : '';
    }

    function videoEmbedUrl(link, settings) {
        var video = parseVideoLink(link);
        if (!video) return null;
        var s = videoSettings(settings);
        var start = videoSeconds(s.start);
        if (start === null) start = video.start;
        var end = videoSeconds(s.end);
        var mute = s.mute || s.autoplay;

        if (video.provider === 'youtube') {
            return (s.privacy ? 'https://www.youtube-nocookie.com' : 'https://www.youtube.com') +
                '/embed/' + video.id + videoQuery([
                    ['start', start],
                    ['end', (end && (!start || end > start)) ? end : null],
                    ['autoplay', s.autoplay ? 1 : null],
                    ['mute', mute ? 1 : null],
                    ['playsinline', s.autoplay ? 1 : null],
                    ['loop', s.loop ? 1 : null],
                    ['playlist', s.loop ? video.id : null],
                    ['controls', s.controls ? null : 0]
                ]);
        }

        return 'https://player.vimeo.com/video/' + video.id + videoQuery([
                ['autoplay', s.autoplay ? 1 : null],
                ['muted', mute ? 1 : null],
                ['loop', s.loop ? 1 : null],
                ['controls', s.controls ? null : 0],
                ['dnt', s.privacy ? 1 : null]
            ]) + (start ? '#t=' + start + 's' : '');
    }

    function getVideoPreviewHtml(url, settings) {
        var embedUrl = videoEmbedUrl(url, settings);
        if (!embedUrl) return '';
        var s = videoSettings(settings);
        var holder = VIDEO_MAX_WIDTH[s.aspect_ratio]
            ? ' style="max-width:' + VIDEO_MAX_WIDTH[s.aspect_ratio] + ';margin:0 auto;"' : '';
        return '<div' + holder + '><div style="position:relative;padding-bottom:' + VIDEO_RATIOS[s.aspect_ratio] + '%;height:0;">' +
            '<iframe src="' + escHtml(embedUrl) + '" style="position:absolute;top:0;left:0;width:100%;height:100%;border:none;" ' +
            'allow="autoplay; encrypted-media; picture-in-picture; fullscreen" ' +
            'referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe></div></div>';
    }

    /** A number of seconds as a person would write it back: 90 -> "1:30". */
    function videoClock(seconds) {
        if (!seconds) return '';
        var h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), sec = seconds % 60;
        var pad = function(n) { return (n < 10 ? '0' : '') + n; };
        return h ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec);
    }

    function buildAccordionItemRow(item, i) {
        return '<div class="accordion-item-row">' +
            '<div style="flex:1;">' +
                '<input type="text" class="form-control form-control-sm mb-1 acc-title" placeholder="Question / Title" value="' + escHtml(item.title || '') + '">' +
                '<textarea class="form-control form-control-sm acc-body" rows="2" placeholder="Answer / Body">' + escHtml(item.body || '') + '</textarea>' +
            '</div>' +
            '<button type="button" class="btn btn-xs btn-danger remove-accordion-item" data-index="' + i + '"><i class="fas fa-trash"></i></button>' +
        '</div>';
    }

    function initAccordionEditor(block) {
        $(document).off('click', '#add-accordion-item').on('click', '#add-accordion-item', function() {
            var $list = $('#accordion-items-list');
            var count = $list.find('.accordion-item-row').length;
            $list.append(buildAccordionItemRow({ title: '', body: '' }, count));
        });
        $(document).off('click', '.remove-accordion-item').on('click', '.remove-accordion-item', function() {
            $(this).closest('.accordion-item-row').remove();
        });
    }

    function carouselThumb(url) {
        return url
            ? '<img src="' + escHtml(url) + '" style="width:100px;height:60px;object-fit:cover;border-radius:6px;border:1px solid #e5e7eb;">'
            : '<div style="width:100px;height:60px;background:#f3f4f6;border-radius:6px;border:2px dashed #d1d5db;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:0.7em;">No image</div>';
    }

    function buildCarouselSlideRow(slide, i) {
        var hasWords = !!(slide.heading || slide.text || slide.button_label);
        return '<div class="carousel-slide-row" style="margin-bottom:8px;padding:8px;background:#f8f9fa;border-radius:6px;">' +
            '<div style="display:flex;gap:10px;align-items:flex-start;">' +
                '<span class="slide-handle text-muted" title="Drag to reorder" style="cursor:grab;padding-top:20px;"><i class="fas fa-grip-vertical"></i></span>' +
                '<div class="slide-thumb" style="flex-shrink:0;cursor:pointer;" title="Click to change">' + carouselThumb(slide.image_url) + '</div>' +
                '<input type="hidden" class="slide-image" value="' + escHtml(slide.image_url || '') + '">' +
                '<div style="flex:1;min-width:0;">' +
                    '<input type="text" class="form-control form-control-sm mb-1 slide-heading" placeholder="Heading on the picture (optional)" value="' + escHtml(slide.heading || '') + '">' +
                    '<input type="text" class="form-control form-control-sm slide-link vela-link-input" placeholder="Make the whole picture a link (optional)" value="' + escHtml(slide.link || '') + '">' +
                '</div>' +
                '<button type="button" class="btn btn-sm btn-outline-danger remove-carousel-slide" title="Remove"><i class="fas fa-times"></i></button>' +
            '</div>' +
            '<details class="slide-more mt-2"' + (hasWords && (slide.text || slide.button_label) ? ' open' : '') + '>' +
                '<summary style="cursor:pointer;font-size:.85em;" class="text-muted">Text and button</summary>' +
                '<div class="mt-2">' +
                    '<textarea class="form-control form-control-sm mb-1 slide-text" rows="2" placeholder="A line or two under the heading">' + escHtml(slide.text || '') + '</textarea>' +
                    '<div class="form-row">' +
                        '<div class="col-5"><input type="text" class="form-control form-control-sm slide-button-label" placeholder="Button label" value="' + escHtml(slide.button_label || '') + '"></div>' +
                        '<div class="col-7"><input type="text" class="form-control form-control-sm slide-button-url vela-link-input" placeholder="Button link, e.g. /contact-us" value="' + escHtml(slide.button_url || '') + '"></div>' +
                    '</div>' +
                    '<input type="text" class="form-control form-control-sm mt-1 slide-caption" placeholder="Caption — shown only when there is no heading, text or button" value="' + escHtml(slide.caption || '') + '">' +
                '</div>' +
            '</details>' +
        '</div>';
    }

    function initCarouselEditor(block) {
        $(document).off('click', '#add-carousel-slide').on('click', '#add-carousel-slide', function() {
            openMediaBrowser(function(media) {
                var $list = $('#carousel-slides-list');
                $list.append(buildCarouselSlideRow({ image_url: media.url, caption: media.alt || '' }, $list.find('.carousel-slide-row').length));
            });
        });
        $(document).off('click', '#bulk-add-carousel').on('click', '#bulk-add-carousel', function() {
            openMediaBrowserMulti(function(items) {
                var $list = $('#carousel-slides-list');
                items.forEach(function(media) {
                    $list.append(buildCarouselSlideRow({ image_url: media.url, caption: media.alt || '' }, $list.find('.carousel-slide-row').length));
                });
            });
        });
        $(document).off('click', '.slide-thumb').on('click', '.slide-thumb', function() {
            var $row = $(this).closest('.carousel-slide-row');
            openMediaBrowser(function(media) {
                $row.find('.slide-image').val(media.url);
                $row.find('.slide-thumb').html(carouselThumb(media.url));
                if (media.alt && !$row.find('.slide-caption').val()) $row.find('.slide-caption').val(media.alt);
            });
        });
        $(document).off('click', '.remove-carousel-slide').on('click', '.remove-carousel-slide', function() {
            $(this).closest('.carousel-slide-row').remove();
            _blockEditTouched = true;
        });

        // The order of the slides is the order they play in.
        var list = document.getElementById('carousel-slides-list');
        if (list && window.Sortable) {
            Sortable.create(list, { handle: '.slide-handle', animation: 150, onEnd: function () { _blockEditTouched = true; } });
        }

        // A tile is a picture of the choice; clicking it sets the hidden input
        // the rest of the form reads, exactly as the dropdown it replaced did.
        $(document).off('click.carouselTile').on('click.carouselTile', '.carousel-tile', function () {
            if (this.disabled) return;
            var $tile = $(this);
            $tile.closest('.vela-tiles').find('.carousel-tile').removeClass('active').attr('aria-pressed', 'false');
            $tile.addClass('active').attr('aria-pressed', 'true');
            $('#' + $tile.data('input')).val($tile.data('value')).trigger('change');
            _blockEditTouched = true;
        });

        $(document).off('click.carouselPreset').on('click.carouselPreset', '.carousel-preset', function () {
            var s = CAROUSEL_PRESETS[$(this).data('preset')].settings;
            ['per_view', 'ratio', 'text_position', 'effect'].forEach(function (key) {
                var id = 'carousel-' + key.replace('_', '-');
                $('#' + id).val(s[key]);
                $('.carousel-tile[data-input="' + id + '"]').each(function () {
                    var on = String($(this).data('value')) === String(s[key]);
                    $(this).toggleClass('active', on).attr('aria-pressed', on ? 'true' : 'false');
                });
            });
            $('#carousel-autoplay').prop('checked', s.autoplay);
            $('.carousel-preset').removeClass('active');
            $(this).addClass('active');
            _blockEditTouched = true;
            syncCarouselOptions();
        });

        // Fade shows one picture over another, so it has no meaning with
        // several at once; where the words sit applies only to words on a picture.
        function syncCarouselOptions() {
            var multi = parseInt($('#carousel-per-view').val(), 10) > 1;
            if (multi && $('#carousel-effect').val() === 'fade') {
                $('#carousel-effect').val('slide');
                $('.carousel-tile[data-input="carousel-effect"]').each(function () {
                    $(this).toggleClass('active', $(this).data('value') === 'slide');
                });
            }
            $('.carousel-tile[data-input="carousel-effect"][data-value="fade"]').prop('disabled', multi);
            $('#carousel-effect-note').prop('hidden', !multi);
            $('#carousel-text-position-group').prop('hidden', multi);
            $('#carousel-interval-group').prop('hidden', !$('#carousel-autoplay').is(':checked'));
            drawCarouselPreview();
        }
        $(document).off('change.carouselOpts').on('change.carouselOpts', '#carousel-per-view, #carousel-autoplay, #carousel-ratio, #carousel-text-position, #carousel-effect', syncCarouselOptions);
        // The preview follows the slides too: a heading typed, a picture swapped.
        $(document).off('input.carouselPreview change.carouselPreview')
            .on('input.carouselPreview change.carouselPreview', '#carousel-slides-list input, #carousel-slides-list textarea', drawCarouselPreview);
        var listObserver = new MutationObserver(drawCarouselPreview);
        if (list) listObserver.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
        syncCarouselOptions();
    }

    // Starting points, each a whole look rather than four settings to work out.
    var CAROUSEL_PRESETS = {
        banner: {
            label: 'Banner', hint: 'Big picture with a heading and a button — the top of a home page',
            settings: { per_view: 1, ratio: '21:9', text_position: 'left', effect: 'slide', autoplay: true, words: true }
        },
        slideshow: {
            label: 'Photo slideshow', hint: 'One photo at a time, fading into the next',
            settings: { per_view: 1, ratio: '16:9', text_position: 'center', effect: 'fade', autoplay: true, words: false }
        },
        cards: {
            label: 'Row of cards', hint: 'Three at a time with a title under each — dishes, products, work',
            settings: { per_view: 3, ratio: '4:5', text_position: 'center', effect: 'slide', autoplay: false, words: true }
        }
    };

    // A little drawing of a carousel: grey boxes are pictures, white lines words.
    function carouselDrawing(s) {
        var n = parseInt(s.per_view, 10) || 1;
        var ratio = (s.ratio && s.ratio !== 'auto' ? s.ratio : '16:9').replace(':', ' / ');
        var boxes = '';
        for (var i = 0; i < n; i++) {
            var words = s.words
                ? (n === 1
                    ? '<span class="vc-d-words vc-d-words--' + (s.text_position || 'center') + '"><i class="vc-d-h"></i><i class="vc-d-t"></i><i class="vc-d-b"></i></span>'
                    : '')
                : '';
            boxes += '<span class="vc-d-slide"><span class="vc-d-pic" style="aspect-ratio:' + ratio + '">' + words + '</span>' +
                (s.words && n > 1 ? '<i class="vc-d-under"></i><i class="vc-d-under vc-d-under--short"></i>' : '') + '</span>';
        }
        return '<span class="vc-d"><span class="vc-d-row">' + boxes + '</span><span class="vc-d-dots"><i class="on"></i><i></i><i></i></span></span>';
    }

    function carouselTiles(inputId, value, options, extraClass, tileClass) {
        return '<div class="vela-tiles ' + (extraClass || 'vela-tiles--4') + ' mb-3">' + options.map(function (o) {
            var on = String(o.value) === String(value);
            return '<button type="button" class="vela-tile ' + (tileClass || 'carousel-tile') + (on ? ' active' : '') + '" aria-pressed="' + on + '"' +
                ' data-input="' + inputId + '" data-value="' + escHtml(String(o.value)) + '">' +
                o.art + '<span class="vela-tile-label">' + escHtml(o.label) + '</span></button>';
        }).join('') + '</div>';
    }

    // The block as it will look, drawn from the slides in the form — their
    // own pictures and words — so a setting is seen rather than imagined.
    function drawCarouselPreview() {
        var box = document.getElementById('carousel-live-preview');
        if (!box) return;
        var n = parseInt($('#carousel-per-view').val(), 10) || 1;
        var ratio = $('#carousel-ratio').val() || 'auto';
        var position = $('#carousel-text-position').val() || 'center';
        var rows = $('#carousel-slides-list .carousel-slide-row').toArray();

        if (!rows.length) {
            box.innerHTML = '<div class="vc-preview-empty">Add a slide above to see it here.</div>';
            return;
        }

        var cells = rows.slice(0, n).map(function (row) {
            var $r = $(row);
            var img = $r.find('.slide-image').val();
            var heading = $r.find('.slide-heading').val();
            var text = $r.find('.slide-text').val();
            var button = $.trim($r.find('.slide-button-label').val()) && $.trim($r.find('.slide-button-url').val()) ? $r.find('.slide-button-label').val() : '';
            var caption = $r.find('.slide-caption').val();
            var hasWords = !!(heading || text || button);
            var words = '<div class="vc-p-words">' +
                (heading ? '<div class="vc-p-heading">' + escHtml(heading) + '</div>' : '') +
                (text ? '<div class="vc-p-text">' + escHtml(text) + '</div>' : '') +
                (button ? '<span class="vc-p-button">' + escHtml(button) + '</span>' : '') +
            '</div>';
            var pic = '<div class="vc-p-pic' + (ratio === 'auto' ? ' vc-p-pic--auto' : '') + (hasWords && n === 1 ? ' has-words' : '') + '"' +
                ' style="' + (ratio !== 'auto' ? 'aspect-ratio:' + ratio.replace(':', ' / ') + ';' : '') + '">' +
                (img ? '<img src="' + escHtml(img) + '" alt="">' : '') +
                (hasWords && n === 1 ? '<div class="vc-p-overlay vc-p-overlay--' + position + '">' + words + '</div>' : '') +
            '</div>';
            return '<div class="vc-p-slide">' + pic +
                (hasWords && n > 1 ? '<div class="vc-p-below">' + words + '</div>' : '') +
                (!hasWords && caption ? '<div class="vc-p-caption">' + escHtml(caption) + '</div>' : '') +
            '</div>';
        });
        // Fewer slides than places: the empty places show there is room.
        for (var i = cells.length; i < n; i++) cells.push('<div class="vc-p-slide vc-p-slide--empty"><div class="vc-p-pic" style="aspect-ratio:' + (ratio === 'auto' ? '4 / 3' : ratio.replace(':', ' / ')) + '"></div></div>');

        var arrows = rows.length > n ? '<span class="vc-p-arrow vc-p-arrow--prev">&#8249;</span><span class="vc-p-arrow vc-p-arrow--next">&#8250;</span>' : '';
        box.innerHTML = '<div class="vc-p-stage">' + '<div class="vc-p-row" style="--n:' + n + '">' + cells.join('') + '</div>' + arrows + '</div>' +
            '<div class="vc-p-foot">' + rows.length + ' slide' + (rows.length === 1 ? '' : 's') +
                (rows.length > n ? ' · showing ' + (n === 1 ? 'the first' : 'the first ' + n) : '') +
                ($('#carousel-autoplay').is(':checked') ? ' · plays by itself' : '') +
                (n > 1 ? ' · phones show one at a time' : '') + '</div>';
    }

    function buildGalleryImageRow(img, i) {
        var thumb = img.url ? '<img src="' + escHtml(img.url) + '" style="width:80px;height:80px;object-fit:cover;border-radius:6px;border:1px solid #e5e7eb;">' : '<div style="width:80px;height:80px;background:#f3f4f6;border-radius:6px;border:2px dashed #d1d5db;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:0.75em;">No image</div>';
        return '<div class="gallery-image-row" style="display:flex;gap:10px;align-items:flex-start;margin-bottom:8px;padding:8px;background:#f8f9fa;border-radius:6px;">' +
            '<span class="gal-handle text-muted" title="Drag to reorder" style="cursor:grab;padding-top:28px;"><i class="fas fa-grip-vertical"></i></span>' +
            '<div class="gal-thumb" style="flex-shrink:0;cursor:pointer;" title="Click to change">' + thumb + '</div>' +
            '<input type="hidden" class="gal-url" value="' + escHtml(img.url || '') + '">' +
            '<div style="flex:1;min-width:0;">' +
                '<input type="text" class="form-control form-control-sm gal-alt" placeholder="Caption / alt text" value="' + escHtml(img.alt || img.caption || '') + '">' +
            '</div>' +
            '<button type="button" class="btn btn-sm btn-outline-danger remove-gallery-image" title="Remove"><i class="fas fa-times"></i></button>' +
        '</div>';
    }

    function initGalleryEditor(block) {
        $(document).off('click', '#add-gallery-image').on('click', '#add-gallery-image', function() {
            openMediaBrowser(function(media) {
                var $list = $('#gallery-images-list');
                $list.append(buildGalleryImageRow({ url: media.url, alt: media.alt || '' }, $list.find('.gallery-image-row').length));
            });
        });
        $(document).off('click', '#bulk-add-gallery').on('click', '#bulk-add-gallery', function() {
            openMediaBrowserMulti(function(items) {
                var $list = $('#gallery-images-list');
                items.forEach(function(media) {
                    $list.append(buildGalleryImageRow({ url: media.url, alt: media.alt || '' }, $list.find('.gallery-image-row').length));
                });
            });
        });
        $(document).off('click', '.gal-thumb').on('click', '.gal-thumb', function() {
            var $row = $(this).closest('.gallery-image-row');
            openMediaBrowser(function(media) {
                $row.find('.gal-url').val(media.url);
                $row.find('.gal-thumb').html('<img src="' + escHtml(media.url) + '" style="width:80px;height:80px;object-fit:cover;border-radius:6px;border:1px solid #e5e7eb;">');
                if (media.alt && !$row.find('.gal-alt').val()) $row.find('.gal-alt').val(media.alt);
            });
        });
        $(document).off('click', '.remove-gallery-image').on('click', '.remove-gallery-image', function() {
            $(this).closest('.gallery-image-row').remove();
            _blockEditTouched = true;
        });

        var list = document.getElementById('gallery-images-list');
        if (list && window.Sortable) {
            Sortable.create(list, { handle: '.gal-handle', animation: 150, onEnd: function () { _blockEditTouched = true; drawGalleryPreview(); } });
        }

        $(document).off('click.galleryTile').on('click.galleryTile', '.gallery-tile', function () {
            var $tile = $(this);
            $tile.closest('.vela-tiles').find('.gallery-tile').removeClass('active').attr('aria-pressed', 'false');
            $tile.addClass('active').attr('aria-pressed', 'true');
            $('#' + $tile.data('input')).val($tile.data('value')).trigger('change');
            _blockEditTouched = true;
        });

        // Shape and focus mean nothing when nothing is cropped.
        function syncGalleryOptions() {
            var masonry = $('#gallery-layout').val() === 'masonry';
            $('#gallery-crop-options').prop('hidden', masonry);
            $('#gallery-masonry-note').prop('hidden', !masonry);
            drawGalleryPreview();
        }
        $(document).off('change.galleryOpts').on('change.galleryOpts', '#gallery-layout, #gallery-ratio, #gallery-focus, #gallery-columns, #gallery-gap', syncGalleryOptions);
        $(document).off('input.galleryPreview').on('input.galleryPreview', '#gallery-images-list input', drawGalleryPreview);
        if (list) new MutationObserver(drawGalleryPreview).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'value'] });
        syncGalleryOptions();
    }

    // A small drawing of a gallery layout for its tile.
    function galleryDrawing(layout) {
        var cells = '';
        if (layout === 'masonry') {
            var cols = [[18, 30, 14], [28, 12, 22], [14, 26, 20]];
            cells = '<span class="vg-d-masonry">' + cols.map(function (c) {
                return '<span>' + c.map(function (h) { return '<i style="height:' + h + 'px"></i>'; }).join('') + '</span>';
            }).join('') + '</span>';
        } else if (layout === 'featured') {
            cells = '<span class="vg-d-grid vg-d-grid--featured"><i class="big"></i><i></i><i></i><i></i><i></i></span>';
        } else {
            cells = '<span class="vg-d-grid"><i></i><i></i><i></i><i></i><i></i><i></i></span>';
        }
        return '<span class="vc-d">' + cells + '</span>';
    }

    // The gallery as it will look, from the pictures in the form.
    function drawGalleryPreview() {
        var box = document.getElementById('gallery-live-preview');
        if (!box) return;
        var layout = $('#gallery-layout').val() || 'grid';
        var ratio = ($('#gallery-ratio').val() || '1:1').replace(':', ' / ');
        var focus = $('#gallery-focus').val() || 'center';
        var columns = Math.min(6, Math.max(1, parseInt($('#gallery-columns').val(), 10) || 3));
        var gap = Math.max(0, parseInt($('#gallery-gap').val(), 10) || 0);
        var urls = $('#gallery-images-list .gal-url').map(function () { return this.value; }).get().filter(Boolean);

        if (!urls.length) {
            box.innerHTML = '<div class="vc-preview-empty">Add pictures above to see them here.</div>';
            return;
        }
        var shown = urls.slice(0, layout === 'featured' ? 7 : 9);
        // The preview is a third of the page's width, so the gap is drawn at a third too.
        var g = Math.round(gap / 2);
        var items = shown.map(function (u, i) {
            return '<div class="vg-p-item' + (layout === 'featured' && i === 0 ? ' vg-p-item--featured' : '') + '">' +
                '<img src="' + escHtml(u) + '" alt="" style="object-position:' + focus + '"></div>';
        }).join('');
        box.innerHTML = '<div class="vg-p vg-p--' + layout + '" style="--c:' + columns + ';--g:' + g + 'px;--r:' + ratio + '">' + items + '</div>' +
            '<div class="vc-p-foot">' + urls.length + ' picture' + (urls.length === 1 ? '' : 's') +
                (urls.length > shown.length ? ' · showing the first ' + shown.length : '') +
                (columns > 2 ? ' · phones show two across' : '') + '</div>';
    }

    function buildTestimonialRow(t, i) {
        var photoThumb = t.photo_url ? '<img src="' + escHtml(t.photo_url) + '" style="width:48px;height:48px;object-fit:cover;border-radius:50%;border:1px solid #e5e7eb;">' : '<div style="width:48px;height:48px;background:#f3f4f6;border-radius:50%;border:2px dashed #d1d5db;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:0.65em;">Photo</div>';
        return '<div class="testi-row" style="margin-bottom:10px;padding:10px;background:#f8f9fa;border-radius:6px;border-left:3px solid #3b82f6;">' +
            '<div style="display:flex;gap:10px;align-items:flex-start;margin-bottom:8px;">' +
                '<div class="testi-photo-thumb" style="flex-shrink:0;cursor:pointer;" title="Click to set photo">' + photoThumb + '</div>' +
                '<input type="hidden" class="testi-photo" value="' + escHtml(t.photo_url || '') + '">' +
                '<div style="flex:1;">' +
                    '<input type="text" class="form-control form-control-sm mb-1 testi-name" placeholder="Name" value="' + escHtml(t.name || '') + '">' +
                    '<input type="text" class="form-control form-control-sm testi-title" placeholder="Title / Role" value="' + escHtml(t.title || '') + '">' +
                '</div>' +
                '<button type="button" class="btn btn-sm btn-outline-danger remove-testimonial" title="Remove"><i class="fas fa-times"></i></button>' +
            '</div>' +
            '<textarea class="form-control form-control-sm testi-quote" rows="2" placeholder="Quote">' + escHtml(t.quote || '') + '</textarea>' +
        '</div>';
    }

    function initTestimonialsEditor(block) {
        $(document).off('click', '#add-testimonial').on('click', '#add-testimonial', function() {
            var $list = $('#testimonials-list');
            var count = $list.find('.testi-row').length;
            $list.append(buildTestimonialRow({ quote: '', name: '', title: '', photo_url: '' }, count));
        });
        $(document).off('click', '.testi-photo-thumb').on('click', '.testi-photo-thumb', function() {
            var $row = $(this).closest('.testi-row');
            openMediaBrowser(function(media) {
                $row.find('.testi-photo').val(media.url);
                $row.find('.testi-photo-thumb').html('<img src="' + escHtml(media.url) + '" style="width:48px;height:48px;object-fit:cover;border-radius:50%;border:1px solid #e5e7eb;">');
            });
        });
        $(document).off('click', '.remove-testimonial').on('click', '.remove-testimonial', function() {
            $(this).closest('.testi-row').remove();
            _blockEditTouched = true;
        });

        $(document).off('click.testiTile').on('click.testiTile', '.testi-tile', function () {
            var $tile = $(this);
            $tile.closest('.vela-tiles').find('.testi-tile').removeClass('active').attr('aria-pressed', 'false');
            $tile.addClass('active').attr('aria-pressed', 'true');
            $('#testi-style').val($tile.data('value'));
            _blockEditTouched = true;
            syncTestimonialOptions();
        });
        $(document).off('change.testiOpts').on('change.testiOpts', '#testi-autoplay', syncTestimonialOptions);

        // Moving on by itself means nothing to cards that stand still.
        function syncTestimonialOptions() {
            $('#testi-slider-options').prop('hidden', $('#testi-style').val() === 'grid');
            $('#testi-interval-group').prop('hidden', !$('#testi-autoplay').is(':checked'));
        }
        syncTestimonialOptions();
    }

    // --- Icon box ---------------------------------------------------------
    //
    // The boxes are edited with their fields named and the icon picked from a
    // grid, under a drawing of the row as it will look. It used to be a stack
    // of unlabelled inputs and a box for typing a Font Awesome class name —
    // which only a developer knows, and a typo in which drew nothing at all.

    // Only names that exist in Font Awesome 5.2, which the admin loads, as well
    // as in 6, which the page loads and which still answers to the 5 names: the
    // icon chosen here is then the icon the page draws.
    var ICON_BOX_ICONS = [
        'fas fa-star|favourite rating quality', 'fas fa-heart|love care', 'fas fa-check-circle|done tick yes included',
        'fas fa-thumbs-up|like good approve', 'fas fa-smile|happy customer friendly', 'fas fa-award|award quality best certified',
        'fas fa-trophy|win best winner', 'fas fa-medal|award prize', 'fas fa-gem|premium luxury value',
        'fas fa-bolt|fast quick power energy electric', 'fas fa-rocket|launch fast growth start', 'fas fa-shipping-fast|delivery fast express',
        'fas fa-truck|delivery shipping transport', 'fas fa-box|package product parcel', 'fas fa-gift|gift present bonus',
        'fas fa-shield-alt|secure safe guarantee warranty protect', 'fas fa-lock|secure private safe', 'fas fa-key|access key property',
        'fas fa-fingerprint|identity secure', 'fas fa-user-shield|privacy protection insurance', 'fas fa-clock|time hours open',
        'fas fa-calendar-alt|date booking schedule appointment', 'fas fa-phone|call contact telephone', 'fas fa-envelope|email mail contact',
        'fas fa-comments|chat talk support message', 'fas fa-headset|support help service call centre', 'fas fa-life-ring|help support rescue',
        'fas fa-map-marker-alt|location address place map', 'fas fa-globe|world international web online', 'fas fa-home|house home property',
        'fas fa-building|office company business', 'fas fa-store|shop store retail', 'fas fa-users|team people community',
        'fas fa-user-tie|professional staff expert consultant', 'fas fa-handshake|partner deal trust agreement', 'fas fa-hands-helping|help volunteer service',
        'fas fa-hand-holding-heart|care charity donate', 'fas fa-balance-scale|legal law fair justice', 'fas fa-chart-line|growth results analytics',
        'fas fa-chart-pie|report data share', 'fas fa-coins|money price save cost', 'fas fa-money-bill-wave|money cash payment',
        'fas fa-piggy-bank|save savings budget', 'fas fa-credit-card|payment card pay', 'fas fa-shopping-cart|shop cart buy order',
        'fas fa-tag|price sale deal', 'fas fa-percent|discount sale offer', 'fas fa-wrench|repair fix maintenance tools',
        'fas fa-cog|settings engineering system', 'fas fa-cogs|process engineering automation', 'fas fa-code|code developer software',
        'fas fa-laptop|computer online web', 'fas fa-mobile-alt|mobile phone app', 'fas fa-wifi|internet wireless connect',
        'fas fa-database|data storage server', 'fas fa-cloud|cloud hosting online', 'fas fa-search|search find inspect',
        'fas fa-lightbulb|idea creative innovation', 'fas fa-bullseye|goal target focus', 'fas fa-flag|goal milestone',
        'fas fa-magic|easy magic automatic', 'fas fa-fire|hot popular trending', 'fas fa-leaf|nature eco green organic',
        'fas fa-seedling|grow eco plant start', 'fas fa-tree|nature outdoor garden', 'fas fa-recycle|eco recycle sustainable',
        'fas fa-sun|sun summer solar', 'fas fa-paw|pet animal dog cat', 'fas fa-coffee|coffee cafe break',
        'fas fa-utensils|food restaurant dining', 'fas fa-camera|photo photography', 'fas fa-music|music sound',
        'fas fa-paint-brush|design paint creative', 'fas fa-palette|design colour art', 'fas fa-book|learn read guide',
        'fas fa-graduation-cap|education training course', 'fas fa-heartbeat|health medical fitness', 'fas fa-medkit|health first aid medical',
        'fas fa-user-md|doctor medical clinic', 'fas fa-tooth|dental dentist', 'fas fa-dumbbell|gym fitness sport',
        'fas fa-car|car vehicle drive', 'fas fa-bicycle|bike cycle', 'fas fa-plane|travel flight',
        'fas fa-anchor|marine boat dive sea'
    ];

    var ICON_BOX_EXAMPLE = [
        { icon: 'fas fa-bolt', title: 'Same-day callout', description: 'Book before noon and we are with you the same day.' },
        { icon: 'fas fa-shield-alt', title: '90-day warranty', description: 'If the fix does not hold, we come back at no charge.' },
        { icon: 'fas fa-headset', title: 'Real people on the phone', description: 'Talk to someone who knows the job, seven days a week.' }
    ];

    function buildIconBoxRow(item) {
        var icon = item.icon || 'fas fa-star';
        return '<div class="ib-row">' +
            '<div class="pt-row-head">' +
                '<span class="ib-handle text-muted" title="Drag to reorder"><i class="fas fa-grip-vertical"></i></span>' +
                '<span class="pt-summary ib-summary"></span>' +
                '<button type="button" class="btn btn-sm btn-light duplicate-iconbox-item" title="Duplicate this box"><i class="far fa-copy"></i></button>' +
                '<button type="button" class="btn btn-sm btn-light remove-iconbox-item" title="Remove this box"><i class="fas fa-times"></i></button>' +
            '</div>' +
            '<div class="ib-body">' +
                '<div class="pt-field ib-icon-field"><label>Icon</label>' +
                    '<button type="button" class="ib-icon-btn" title="Choose an icon"><i class="' + escHtml(icon) + '"></i><span>Change</span></button>' +
                    '<input type="hidden" class="ib-icon" value="' + escHtml(icon) + '">' +
                '</div>' +
                '<div class="ib-words-fields">' +
                    '<div class="pt-field"><label>Title</label>' +
                        '<input type="text" class="form-control form-control-sm ib-title" value="' + escHtml(item.title || '') + '" placeholder="e.g. Same-day callout"></div>' +
                    '<div class="pt-field mt-2"><label>Description <small>— optional, a sentence or two</small></label>' +
                        '<textarea class="form-control form-control-sm ib-desc" rows="2" placeholder="e.g. Book before noon and we are with you the same day.">' + escHtml(item.description || '') + '</textarea></div>' +
                    '<div class="ib-link-fields mt-2">' +
                        '<div class="pt-field"><label>Link <small>— optional</small></label>' +
                            '<input type="text" class="form-control form-control-sm ib-link vela-link-input" value="' + escHtml(item.link || '') + '" placeholder="e.g. /services/repairs"></div>' +
                        '<div class="pt-field"><label>Link text <small>— empty makes the whole box the link</small></label>' +
                            '<input type="text" class="form-control form-control-sm ib-link-text" value="' + escHtml(item.link_text || '') + '" placeholder="e.g. Learn more"></div>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="ib-picker" hidden></div>' +
        '</div>';
    }

    function readIconBoxItem($r) {
        return {
            icon: $r.find('.ib-icon').val(),
            title: $r.find('.ib-title').val(),
            description: $r.find('.ib-desc').val(),
            link: $.trim($r.find('.ib-link').val() || ''),
            link_text: $r.find('.ib-link-text').val()
        };
    }

    function iconBoxPickerHtml(current) {
        var picks = ICON_BOX_ICONS.map(function (entry) {
            var cls = entry.split('|')[0];
            var name = cls.replace(/^fas fa-/, '').replace(/-/g, ' ');
            return '<button type="button" class="ib-pick' + (cls === current ? ' is-on' : '') + '" data-icon="' + cls + '"' +
                ' data-keys="' + escHtml(name + ' ' + entry.split('|')[1]) + '" title="' + escHtml(name) + '"><i class="' + cls + '"></i></button>';
        }).join('');
        return '<input type="search" class="form-control form-control-sm ib-picker-search" placeholder="Search — e.g. fast, phone, safe, team">' +
            '<div class="ib-picker-grid">' + picks + '</div>' +
            '<div class="ib-picker-none text-muted" hidden>No icon matches. Try another word, or type a class below.</div>' +
            '<div class="ib-picker-foot">' +
                '<small class="text-muted">Not here? Any free Font Awesome class works:</small>' +
                '<input type="text" class="form-control form-control-sm ib-picker-custom" value="' + escHtml(current) + '" placeholder="fas fa-star">' +
                '<button type="button" class="btn btn-sm btn-outline-secondary ib-picker-close">Done</button>' +
            '</div>';
    }

    // The settings as the page will read them, from the dialog's inputs or
    // from a saved block.
    function iconBoxLook(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        return {
            columns: Math.max(1, Math.min(6, parseInt(s.columns, 10) || 3)),
            layout: one(s.layout, ['vertical', 'horizontal']),
            style: one(s.card_style, ['plain', 'soft', 'outline']),
            shape: one(s.icon_shape, ['none', 'circle', 'square']),
            display: one(s.display, ['grid', 'slider']),
            autoplay: s.autoplay === true || s.autoplay === 'true' || s.autoplay === 1,
            interval: Math.max(2000, parseInt(s.interval, 10) || 5000),
            colour: s.icon_color ? swatchValue(s.icon_color, '') : ''
        };
    }

    function iconBoxDialogSettings() {
        return {
            columns: $('#iconbox-columns').val(),
            layout: $('#iconbox-layout').val(),
            card_style: $('#iconbox-card-style').val(),
            icon_shape: $('#iconbox-icon-shape').val(),
            display: $('#iconbox-display').val(),
            autoplay: $('#iconbox-autoplay').is(':checked'),
            interval: (parseFloat($('#iconbox-interval').val()) || 5) * 1000,
            icon_color: $('#iconbox-icon-color-text').val() || ''
        };
    }

    // A small copy of the row the page draws.
    function iconBoxGridHtml(items, look, mini) {
        items = items.filter(function (it) { return it.icon || it.title; });
        var cols = Math.max(1, Math.min(look.columns, items.length));
        var sliding = look.display === 'slider' && items.length > cols;
        // A slider shows its first few, with the arrows and dots it moves by.
        if (sliding) {
            return '<div class="ibp-slider' + (mini ? ' ibp-slider--mini' : '') + '"><span class="ibp-arrow">&#8249;</span>' +
                iconBoxGridHtml(items.slice(0, cols), $.extend({}, look, { display: 'grid' }), mini) +
                '<span class="ibp-arrow">&#8250;</span></div>' +
                '<div class="ibp-dots">' + items.slice(0, items.length - cols + 1).map(function (x, i) { return '<i' + (i ? '' : ' class="on"') + '></i>'; }).join('') + '</div>';
        }
        return '<div class="ibp-grid ibp--' + look.layout + ' ibp--' + look.style + ' ibp-shape--' + look.shape + (mini ? ' ibp--mini' : '') + '"' +
            ' style="--cols:' + cols + (look.colour ? ';--ibp-icon:' + escHtml(look.colour) : '') + '">' +
            items.map(function (it) {
                return '<div class="ibp-box"><span class="ibp-icon"><i class="' + escHtml(it.icon || 'fas fa-star') + '"></i></span>' +
                    '<div class="ibp-words">' +
                        (it.title ? '<div class="ibp-title">' + escHtml(it.title) + '</div>' : '') +
                        (it.description ? '<div class="ibp-desc">' + escHtml(it.description) + '</div>' : '') +
                        (it.link && it.link_text ? '<div class="ibp-link">' + escHtml(it.link_text) + ' &rarr;</div>' : '') +
                    '</div></div>';
            }).join('') + '</div>';
    }

    function drawIconBoxPreview() {
        var box = document.getElementById('iconbox-live-preview');
        if (!box) return;
        var $rows = $('#iconbox-items-list .ib-row');
        var items = $rows.map(function () { return readIconBoxItem($(this)); }).get();
        var look = iconBoxLook(iconBoxDialogSettings());

        $rows.each(function (i) {
            var it = items[i];
            $(this).find('.ib-summary').html('<i class="' + escHtml(it.icon || 'fas fa-star') + ' ib-summary-icon"></i> <strong>' +
                escHtml(it.title || 'Box ' + (i + 1)) + '</strong>' +
                (it.link ? ' <small class="text-muted"><i class="fas fa-link"></i> ' + escHtml(it.link_text ? it.link_text : 'whole box') + '</small>' : ''));
        });

        // "4 in a row" makes room for four; it does not make a fourth.
        var sliding = look.display === 'slider';
        $('#iconbox-slider-options').prop('hidden', !sliding);
        $('#iconbox-interval-group').prop('hidden', !$('#iconbox-autoplay').is(':checked'));
        $('#iconbox-columns-title').html(sliding ? 'Boxes at a time <small>— the slider moves when there are more boxes than this</small>' : 'Boxes in a row <small>— how many sit side by side; add or remove boxes below</small>');
        var missing = !sliding && items.length && items.length < look.columns;
        $('#iconbox-columns-note').prop('hidden', !missing).text(missing
            ? 'You have ' + items.length + ' box' + (items.length === 1 ? '' : 'es') + ', so ' + items.length + ' show across. Add ' +
              (look.columns - items.length === 1 ? 'one more box' : (look.columns - items.length) + ' more boxes') + ' below to fill ' + look.columns + ' across.'
            : '');

        box.innerHTML = items.length
            ? iconBoxGridHtml(items, look, false) +
              '<div class="vc-p-foot">' + items.length + ' box' + (items.length === 1 ? '' : 'es') + ' · ' +
                (sliding
                    ? (items.length > look.columns ? look.columns + ' at a time, with arrows, dots and swipe' : 'all fit at once, so the slider stands still — add more boxes to make it move') + '; two on a tablet, one on a phone'
                    : 'up to ' + look.columns + ' in a row on a wide screen, one on a phone') + '</div>'
            : '<div class="vc-preview-empty">No boxes yet — add one, or start from the example.</div>';
        $('#iconbox-example').prop('hidden', items.length > 0);
    }

    function initIconBoxEditor() {
        var $list = $('#iconbox-items-list');
        var changed = function () { _blockEditTouched = true; drawIconBoxPreview(); };
        var setIcon = function ($row, icon) {
            $row.find('.ib-icon').val(icon);
            $row.find('.ib-icon-btn i').attr('class', icon);
            $row.find('.ib-pick').removeClass('is-on').filter(function () { return $(this).data('icon') === icon; }).addClass('is-on');
            changed();
        };

        $(document).off('click.iconbox').on('click.iconbox', '#add-iconbox-item', function () {
            var $row = $(buildIconBoxRow({})).appendTo($list);
            $row.find('.ib-title').trigger('focus');
            changed();
        }).on('click.iconbox', '#iconbox-example', function () {
            ICON_BOX_EXAMPLE.forEach(function (it) { $list.append(buildIconBoxRow(it)); });
            changed();
        }).on('click.iconbox', '.duplicate-iconbox-item', function () {
            var $row = $(this).closest('.ib-row');
            $row.after(buildIconBoxRow(readIconBoxItem($row)));
            changed();
        }).on('click.iconbox', '.remove-iconbox-item', function () {
            $(this).closest('.ib-row').remove();
            changed();
        }).on('click.iconbox', '.ib-icon-btn', function () {
            var $row = $(this).closest('.ib-row');
            var $picker = $row.find('.ib-picker');
            var opening = $picker.prop('hidden');
            $list.find('.ib-picker').prop('hidden', true).empty();
            if (!opening) return;
            $picker.html(iconBoxPickerHtml($row.find('.ib-icon').val())).prop('hidden', false);
            $picker.find('.ib-picker-search').trigger('focus');
        }).on('click.iconbox', '.ib-pick', function () {
            var $row = $(this).closest('.ib-row');
            setIcon($row, $(this).data('icon'));
            $row.find('.ib-picker').prop('hidden', true).empty();
        }).on('click.iconbox', '.ib-picker-close', function () {
            $(this).closest('.ib-picker').prop('hidden', true).empty();
        }).on('click.iconbox', '.iconbox-tile', function () {
            var $tile = $(this);
            $tile.closest('.vela-tiles').find('.iconbox-tile').removeClass('active').attr('aria-pressed', 'false');
            $tile.addClass('active').attr('aria-pressed', 'true');
            $('#' + $tile.data('input')).val($tile.data('value'));
            changed();
        });

        $(document).off('input.iconbox').on('input.iconbox', '.ib-picker-search', function () {
            var term = $.trim($(this).val()).toLowerCase();
            var $picker = $(this).closest('.ib-picker');
            var shown = 0;
            $picker.find('.ib-pick').each(function () {
                var hit = !term || String($(this).data('keys')).indexOf(term) > -1;
                $(this).prop('hidden', !hit);
                if (hit) shown++;
            });
            $picker.find('.ib-picker-none').prop('hidden', shown > 0);
        }).on('input.iconbox', '.ib-picker-custom', function () {
            var icon = $.trim($(this).val());
            if (icon) setIcon($(this).closest('.ib-row'), icon);
        }).on('input.iconbox change.iconbox', '#iconbox-items-list .ib-title, #iconbox-items-list .ib-desc, #iconbox-items-list .ib-link, #iconbox-items-list .ib-link-text, #iconbox-autoplay, #iconbox-interval', drawIconBoxPreview);

        // Enter in the search picks the only icon left rather than submitting.
        $(document).off('keydown.iconbox').on('keydown.iconbox', '.ib-picker-search', function (e) {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            var $visible = $(this).closest('.ib-picker').find('.ib-pick:not([hidden])');
            if ($visible.length) $visible.first().trigger('click');
        });

        if ($list[0] && window.Sortable) {
            Sortable.create($list[0], { handle: '.ib-handle', animation: 150, onEnd: changed });
        }
        bindColourFields('iconbox', changed);
        drawIconBoxPreview();
    }

    // =========================================================================
    // Register built-in block types
    // =========================================================================

    PageEditor.registerBlockType('text', {
        icon: 'fa-font',
        label: 'Text',
        defaults: { content: { blocks: [] }, settings: {} },
        renderPreview: function(block) {
            var blocks = (block.content && block.content.blocks) ? block.content.blocks : [];
            if (!blocks.length) return '<em>Empty text block</em>';
            var html = '';
            blocks.forEach(function(b) {
                if (!b.data) return;
                var t = b.type || '';
                var text = b.data.text || '';
                if (t === 'paragraph') {
                    html += '<p>' + text + '</p>';
                } else if (t === 'header') {
                    var level = b.data.level || 2;
                    html += '<h' + level + '>' + text + '</h' + level + '>';
                } else if (t === 'list') {
                    var tag = (b.data.style === 'ordered') ? 'ol' : 'ul';
                    var items = (b.data.items || []);
                    html += '<' + tag + '>' + items.map(function(i) { return '<li>' + (typeof i === 'string' ? i : (i.content || '')) + '</li>'; }).join('') + '</' + tag + '>';
                } else if (t === 'quote') {
                    html += '<blockquote>' + text + '</blockquote>';
                } else if (t === 'table') {
                    var trows = b.data.content || [];
                    html += '<table>' + trows.map(function(r) { return '<tr>' + (r || []).map(function(c) { return '<td>' + c + '</td>'; }).join('') + '</tr>'; }).join('') + '</table>';
                } else if (t === 'image') {
                    html += '<img src="' + escHtml(b.data.file && b.data.file.url ? b.data.file.url : '') + '" style="max-width:100%;">';
                } else {
                    html += '<p>' + text + '</p>';
                }
            });
            return '<div class="admin-preview-text">' + html + '</div>';
        },
        renderEditor: function(block) {
            return '<div class="mb-2"><button type="button" class="btn btn-sm btn-outline-info" id="editorjs-media-btn"><i class="fas fa-images mr-1"></i> Insert from Media Library</button></div>' +
                '<div id="block-editorjs" style="border:1px solid #ced4da;border-radius:4px;min-height:200px;padding:8px;"></div>';
        },
        initEditor: function(block) {
            initEditorJS(block);
            $('#editorjs-media-btn').off('click').on('click', function() {
                openMediaBrowser(function(media) {
                    if (editorJsInstance) {
                        editorJsInstance.blocks.insert('image', {
                            file: { url: media.url },
                            caption: media.alt || '',
                            withBorder: false,
                            stretched: false,
                            withBackground: false
                        });
                    }
                });
            });
        },
        collectData: function(block) {
            if (editorJsInstance) {
                return editorJsInstance.save().then(function(data) {
                    return { content: data, settings: {} };
                });
            }
            return Promise.resolve({ content: block.content, settings: block.settings });
        }
    });

    PageEditor.registerBlockType('image', {
        icon: 'fa-image',
        label: 'Image',
        defaults: { content: { url: '', alt: '', caption: '' }, settings: { link: '', max_width: '100%' } },
        renderPreview: function(block) {
            var url = block.content && block.content.url ? block.content.url : '';
            if (!url) return '<em>No image set</em>';
            var caption = block.content && block.content.caption ? block.content.caption : '';
            return '<div><img src="' + escHtml(url) + '" style="max-width:100%;max-height:200px;border-radius:4px;">' +
                (caption ? '<div style="font-size:0.85em;color:#555;margin-top:4px;">' + escHtml(caption) + '</div>' : '') + '</div>';
        },
        renderEditor: function(block) {
            var url = block.content && block.content.url ? block.content.url : '';
            var alt = block.content && block.content.alt ? block.content.alt : '';
            var caption = block.content && block.content.caption ? block.content.caption : '';
            var link = block.settings && block.settings.link ? block.settings.link : '';
            var maxWidth = block.settings && block.settings.max_width ? block.settings.max_width : '100%';
            return '<div class="form-group"><label>Image</label>' +
                '<div class="d-flex align-items-stretch mb-2" style="gap:10px;">' +
                    '<div class="flex-grow-1 needsclick block-img-dz" id="block-image-dropzone"></div>' +
                    '<button type="button" class="btn btn-outline-info" id="browse-media-btn" style="white-space:nowrap;"><i class="fas fa-images d-block mb-1" style="font-size:1.2em;"></i> Browse<br>Media</button>' +
                '</div>' +
                '<small class="text-muted">Or enter URL manually:</small>' +
                '<input type="text" class="form-control mt-1" id="img-url" value="' + escHtml(url) + '" placeholder="https://...">' +
                '<div class="mt-2" id="img-preview">' + (url ? '<img src="' + escHtml(url) + '" style="max-height:100px;border-radius:4px;">' : '') + '</div>' +
                '</div>' +
                '<div class="form-group"><label>Alt Text</label><input type="text" class="form-control" id="img-alt" value="' + escHtml(alt) + '"></div>' +
                '<div class="form-group"><label>Caption</label><input type="text" class="form-control" id="img-caption" value="' + escHtml(caption) + '"></div>' +
                '<div class="form-group"><label>Link URL (optional)</label><input type="text" class="form-control vela-link-input" id="img-link" value="' + escHtml(link) + '"></div>' +
                '<div class="form-group"><label>Max Width</label><input type="text" class="form-control" id="img-maxwidth" value="' + escHtml(maxWidth) + '" placeholder="100%"></div>';
        },
        initEditor: function(block) {
            initBlockImageDropzone();
            $('#browse-media-btn').off('click').on('click', function() {
                openMediaBrowser(function(media) {
                    $('#img-url').val(media.url);
                    if (media.alt) $('#img-alt').val(media.alt);
                    $('#img-preview').html('<img src="' + escHtml(media.url) + '" style="max-height:100px;border-radius:4px;">');
                });
            });
        },
        collectData: function(block) {
            return {
                content: {
                    url: $('#img-url').val(),
                    alt: $('#img-alt').val(),
                    caption: $('#img-caption').val()
                },
                settings: {
                    link: $('#img-link').val(),
                    max_width: $('#img-maxwidth').val() || '100%'
                }
            };
        }
    });

    PageEditor.registerBlockType('video', {
        icon: 'fa-video',
        label: 'Video',
        defaults: {
            content: { url: '', title: '' },
            settings: JSON.parse(JSON.stringify(VIDEO_DEFAULTS))
        },
        renderPreview: function(block) {
            var videoUrl = (block.content && block.content.url) ? block.content.url : '';
            if (!videoUrl) return '<em>No URL set</em>';
            var html = getVideoPreviewHtml(videoUrl, block.settings);
            return html ? '<div style="max-width:400px;">' + html + '</div>' : escHtml(videoUrl);
        },
        renderEditor: function(block) {
            var c = block.content || {};
            var s = videoSettings(block.settings);
            var check = function(id, key, label) {
                return '<div class="custom-control custom-checkbox custom-control-inline">' +
                    '<input type="checkbox" class="custom-control-input vela-video-opt" id="' + id + '"' + (s[key] ? ' checked' : '') + '>' +
                    '<label class="custom-control-label" for="' + id + '">' + label + '</label></div>';
            };
            var ratios = [['16:9', '16:9 — widescreen'], ['4:3', '4:3'], ['1:1', '1:1 — square'], ['9:16', '9:16 — upright, for Shorts']];

            return '<div class="form-group"><label>Video URL</label>' +
                    '<input type="text" class="form-control vela-video-opt" id="video-url" value="' + escHtml(c.url || '') + '" placeholder="https://www.youtube.com/watch?v=...">' +
                    '<small class="form-text text-muted" id="video-url-note">Paste a YouTube or Vimeo link — a Shorts or live link works too.</small></div>' +

                '<div class="form-group"><label>Title</label>' +
                    '<input type="text" class="form-control" id="video-title" value="' + escHtml(c.title || '') + '" placeholder="What the video is about">' +
                    '<small class="form-text text-muted">Read out by screen readers in place of the player.</small></div>' +

                '<div class="form-row">' +
                    '<div class="form-group col-md-6"><label>Shape</label>' +
                        '<select class="form-control vela-video-opt" id="video-ratio">' +
                            ratios.map(function(r) {
                                return '<option value="' + r[0] + '"' + (s.aspect_ratio === r[0] ? ' selected' : '') + '>' + r[1] + '</option>';
                            }).join('') +
                        '</select></div>' +
                    '<div class="form-group col-md-3"><label for="video-start">Start at</label>' +
                        '<input type="text" class="form-control vela-video-opt vela-video-time" id="video-start" value="' + escHtml(videoClock(videoSeconds(s.start))) + '" placeholder="e.g. 1:30" inputmode="numeric" autocomplete="off">' +
                        '<div class="invalid-feedback" hidden>Write a time like 1:30</div></div>' +
                    '<div class="form-group col-md-3" id="video-end-group"><label for="video-end">End at</label>' +
                        '<input type="text" class="form-control vela-video-opt vela-video-time" id="video-end" value="' + escHtml(videoClock(videoSeconds(s.end))) + '" placeholder="e.g. 2:45" inputmode="numeric" autocomplete="off">' +
                        '<div class="invalid-feedback" hidden>Write a time like 2:45</div></div>' +
                '</div>' +
                // How to write one, said once, where the boxes are. A time is
                // what a person sees on the YouTube player: minutes and seconds.
                '<small class="form-text text-muted mt-n2 mb-3">Minutes and seconds, as the player shows them — <strong>1:30</strong> — or just seconds, <strong>90</strong>. Leave both empty to play the whole video.</small>' +

                '<div class="form-group mb-1">' +
                    check('video-autoplay', 'autoplay', 'Play by itself') +
                    check('video-mute', 'mute', 'Start muted') +
                    check('video-loop', 'loop', 'Play on repeat') +
                    check('video-controls', 'controls', 'Show the player controls') +
                '</div>' +
                '<small class="form-text text-muted mb-3" id="video-options-note"></small>' +

                '<details class="mb-3"><summary style="cursor:pointer;font-weight:500;font-size:.9em;">More options</summary><div class="mt-2">' +
                    check('video-privacy', 'privacy', 'Privacy mode') +
                    '<small class="form-text text-muted">No tracking cookie is set until the visitor presses play (youtube-nocookie.com, or Vimeo\'s do-not-track). Leave it on unless you have a reason not to.</small>' +
                '</div></details>' +

                // The player's thumbnail looks the same whatever time it starts
                // at, so nothing on screen confirmed a time had been taken —
                // which is how "Start at does not work" was reported. This says
                // what the page will do, in words.
                '<div id="video-plays" class="small font-weight-bold mb-2" style="color:var(--vela-accent,#0d6efd);"></div>' +
                '<div id="video-preview" class="mt-2">' + getVideoPreviewHtml(c.url || '', block.settings) + '</div>';
        },
        initEditor: function(block) {
            refreshVideoForm();
        },
        // A time that cannot be read is not saved as "no time": the dialog
        // stays open on the box, which is already red and saying why.
        validate: function() {
            clearTimeout(_videoFormTimer);
            refreshVideoForm();
            var $bad = $('.vela-video-time.is-invalid:visible').first();
            if (!$bad.length) return true;
            $bad.trigger('focus');
            return false;
        },
        collectData: function(block) {
            // Times are kept as seconds whatever was typed, so the page, the AI
            // tools and the next time this form opens all read one form of it.
            var form = videoFormSettings();
            return {
                content: $.extend({}, block.content || {}, {
                    url: $('#video-url').val(),
                    title: $('#video-title').val()
                }),
                settings: $.extend({}, block.settings || {}, form, {
                    start: videoSeconds(form.start),
                    end: videoSeconds(form.end)
                })
            };
        }
    });

    function videoFormSettings() {
        return {
            aspect_ratio: $('#video-ratio').val(),
            start: $('#video-start').val(),
            end: $('#video-end').val(),
            autoplay: $('#video-autoplay').is(':checked'),
            mute: $('#video-mute').is(':checked'),
            loop: $('#video-loop').is(':checked'),
            controls: $('#video-controls').is(':checked'),
            privacy: $('#video-privacy').is(':checked')
        };
    }

    /**
     * Keep the form honest about what the player will actually do.
     *
     * Three things a setting cannot say for itself: that autoplay has to be
     * muted or no browser will start it, that Vimeo has no end time, and that
     * the link just pasted carries a start time of its own.
     */
    function refreshVideoForm() {
        if (!$('#video-url').length) return;
        var url = $('#video-url').val();
        var video = parseVideoLink(url);
        var form = videoFormSettings();

        var $mute = $('#video-mute');
        if (form.autoplay) {
            // Remember whether this was the person's choice or ours, so taking
            // autoplay off again does not leave a mute behind they never set.
            if (!$mute.prop('disabled')) $mute.data('velaForced', !$mute.prop('checked'));
            $mute.prop('checked', true).prop('disabled', true);
            form.mute = true;
        } else if ($mute.prop('disabled')) {
            if ($mute.data('velaForced')) $mute.prop('checked', false);
            $mute.prop('disabled', false).removeData('velaForced');
            form.mute = $mute.prop('checked');
        }

        $('#video-end-group').toggle(!video || video.provider !== 'vimeo');

        var urlNote = 'Paste a YouTube or Vimeo link — a Shorts or live link works too.';
        if (url && !video) {
            urlNote = 'That is not a YouTube or Vimeo link, so nothing will show.';
        } else if (video) {
            urlNote = (video.provider === 'youtube' ? 'YouTube' : 'Vimeo') + ' video found.';
            if (video.start && !videoSeconds(form.start)) {
                urlNote += ' The link starts at ' + videoClock(video.start) + ', so the video will too — type a time in Start at to change it.';
            }
        }
        $('#video-url-note').text(urlNote);

        var notes = [];
        if (form.autoplay) notes.push('A video that plays by itself has to start muted — browsers will not start one with sound.');
        if (video && video.provider === 'vimeo') {
            notes.push('Vimeo has no end time.');
            if (!form.controls) notes.push('Hiding the controls works only on a paid Vimeo plan.');
        }
        var start = videoSeconds(form.start), end = videoSeconds(form.end);
        var isVimeo = video && video.provider === 'vimeo';

        // Each box says whether it was understood.
        // The hint is shown and hidden here rather than left to Bootstrap's
        // `.is-invalid ~ .invalid-feedback`: the admin stylesheet shows every
        // .invalid-feedback outright, so both hints stood under both boxes in
        // red — under a time that had been read perfectly well.
        [['#video-start', !!String(form.start || '').trim() && start === null],
         ['#video-end', !isVimeo && !!String(form.end || '').trim() && end === null]].forEach(function(pair) {
            $(pair[0]).toggleClass('is-invalid', pair[1])
                .siblings('.invalid-feedback').prop('hidden', !pair[1]);
        });

        if (end && start && end <= start) notes.push('End at is before Start at, so the video plays to the end.');
        $('#video-options-note').text(notes.join(' '));

        // And the whole of it in one sentence, because the preview cannot show it.
        var from = start || (video && video.start) || null;
        var to = (!isVimeo && end && (!from || end > from)) ? end : null;
        var plays = '';
        if (video && (from || to)) {
            plays = '▶ Plays ' + (from ? 'from ' + videoClock(from) : 'from the start') +
                (to ? ' to ' + videoClock(to) : ' to the end') +
                (from && !start ? ' — the time in the link' : '') + '.';
        }
        $('#video-plays').text(plays);

        $('#video-preview').html(getVideoPreviewHtml(url, form));
    }

    // --- Imported sections -------------------------------------------------
    //
    // A section copied from another site is raw markup: the page builder could
    // only ever show its owner a textarea full of HTML, so the one thing they
    // wanted to do — change the wording, swap a picture — was the one thing
    // they could not. The importer marks each piece of wording, each image and
    // each link with data-vela-field, and these helpers turn those marks into
    // an ordinary form, with the section itself rendered beside it under the
    // page's real stylesheet.

    var _htmlDoc = null;          // parsed copy of the block being edited
    var _htmlHasFields = false;   // does this block carry importer field marks?
    var _htmlHidden = [];         // ids of parts the user chose not to show
    var _htmlMoveUnavailable = false; // the preview could not load SortableJS
    var _htmlSelected = null;     // path of the part held in the preview, if any
    // Whether the redraw about to happen should HOLD that part or merely show
    // the bar on it. Holding is right when the work is happening in the panel
    // out here — a part duplicated, a picture put in — because the pointer is
    // nowhere near the preview and the choice has to survive the trip. After a
    // drop it is wrong: the pointer is already in the section, the next thing
    // it does is reach for another card, and a held part means the bar never
    // follows it there. Reported as "after I drop one, there is nothing left
    // to drag".
    var _htmlSelectedHold = true;
    var _htmlTab = 'content';     // which tab of the panel is open
    var _htmlPartStyles = {};     // per-part styling, keyed by field or part id
    var _htmlPreviewTimer = null;

    /**
     * Bring a section imported before these controls existed up to date.
     *
     * The marks the form and the design panel read — the block id, the grids,
     * the fields — are added at import time. Sections copied before that carry
     * none of them, and their owner would have to re-copy the page to get an
     * editable one. They are cheap to work out from the markup itself, so an
     * old section repairs itself the first time it is opened.
     */
    /** What a layout framework puts on something meant to be a column. */
    var COLUMN_CLASS = /(^|[\s:])(col-span|col-start|col-end|basis-|flex-1|w-1\/2|w-1\/3|w-2\/3)/;

    function upgradeImportedBlock(doc) {
        var wrapper = doc.querySelector('[data-vela-block]')
            || doc.querySelector('[class*="vela-import-"]');
        if (!wrapper) return doc;

        if (!wrapper.hasAttribute('data-vela-block')) {
            wrapper.setAttribute('data-vela-block', 'b' + Math.abs(hashString(wrapper.innerHTML)).toString(16).slice(0, 10));
        }

        // Rows the layout controls can act on. Two kinds count: a run of
        // identical cards, and a row of columns — a heading beside a form is
        // the arrangement people most want to change, and its two children
        // look nothing alike, so matching on sameness alone left exactly that
        // row with no control at all.
        var gridIndex = 0;
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-grid]'), function(el) {
            var n = parseInt((el.getAttribute('data-vela-grid') || '').slice(1), 10);
            if (n >= gridIndex) gridIndex = n;
        });

        Array.prototype.forEach.call(wrapper.querySelectorAll('*'), function(el) {
            if (el.hasAttribute('data-vela-grid')) return;

            var kids = el.children;
            if (kids.length < 2) return;

            // A class they all CARRY, not a class list they all match. The
            // mirror of SectionImporter::markGrids, and it had the same fault:
            // `card card-chat` and `card card-task` are the commonest shape a
            // set of cards takes and they do not match each other, so the row
            // was not a row, no child was a card, and the only handle anyone
            // had on a card was whatever happened to be marked inside it.
            var tag = null;
            var shared = null;
            var same = true;
            var columns = 0;

            for (var i = 0; i < kids.length; i++) {
                var classes = Array.prototype.slice.call(kids[i].classList);

                if (tag === null) {
                    tag = kids[i].tagName;
                    shared = classes;
                } else if (tag !== kids[i].tagName) {
                    same = false;
                } else {
                    shared = shared.filter(function(name) { return classes.indexOf(name) > -1; });
                }

                if (COLUMN_CLASS.test(kids[i].className || '')) columns++;
            }

            // Children with no classes at all are still a set: the tag they
            // share is all there is to go on.
            var classless = !kids[0].className;
            if (!((same && (shared.length || classless)) || columns >= 2)) return;

            el.setAttribute('data-vela-grid', 'g' + (++gridIndex));
            el.setAttribute('data-vela-grid-count', String(kids.length));

            // Each child of a row is a card. Naming it is what lets the editor
            // call it a card, let it be clicked as a whole, and let it be taken
            // out — before this the only handle on one was whatever happened to
            // be marked inside it.
            for (var c = 0; c < kids.length; c++) {
                kids[c].setAttribute('data-vela-card', 'c' + gridIndex + '-' + (c + 1));
            }
        });

        if (!doc.querySelector('[data-vela-field]')) {
            var fieldIndex = 0;
            Array.prototype.forEach.call(wrapper.querySelectorAll('*'), function(el) {
                var tag = el.tagName.toLowerCase();
                var kinds = [];
                if (tag === 'img') kinds.push('image');
                if (tag === 'a' && el.getAttribute('href')) kinds.push('link');
                if (['input', 'select', 'textarea'].indexOf(tag) > -1
                    && ['hidden', 'submit', 'button', 'reset', 'image'].indexOf((el.getAttribute('type') || '').toLowerCase()) === -1) {
                    kinds.push('control');
                }

                var childTags = Array.prototype.map.call(el.children, function(c) { return c.tagName.toLowerCase(); });
                var breaksOnly = childTags.length > 0 && childTags.every(function(t) { return t === 'br'; });
                var text = (el.textContent || '').trim();
                if ((childTags.length === 0 || breaksOnly) && text
                    && ['script', 'style', 'img', 'br', 'input'].indexOf(tag) === -1) {
                    kinds.push('text');
                    if (breaksOnly) el.setAttribute('data-vela-field-multiline', '1');
                }

                if (kinds.indexOf('link') === -1 && couldCarryALink(el, kinds)) kinds.push('linkable');

                if (!kinds.length) return;
                el.setAttribute('data-vela-field', 'f' + (++fieldIndex));
                el.setAttribute('data-vela-field-kind', kinds.join(' '));
            });
        }

        wrapLooseText(doc, wrapper);

        return doc;
    }

    /**
     * Whether a link can be put on this element without breaking the markup.
     *
     * The mirror of SectionImporter::couldCarryALink — an <a> inside an <a> is
     * not repaired by the browser, it closes the outer one early, so anything
     * already inside a link is left alone. A card or a bullet qualifies as a
     * whole, because clicking the whole card is what a visitor expects; where
     * it already holds a link of its own, that link is the answer.
     */
    function couldCarryALink(el, kinds) {
        for (var node = el.parentNode; node && node.tagName; node = node.parentNode) {
            if (node.tagName.toLowerCase() === 'a') return false;
        }

        if (el.hasAttribute('data-vela-card') || el.tagName.toLowerCase() === 'li') {
            return !el.querySelector('a[href]');
        }

        return kinds.indexOf('text') > -1 || kinds.indexOf('image') > -1;
    }

    var LOOSE_TEXT_SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, OPTION: 1, TITLE: 1, NOSCRIPT: 1 };

    /**
     * Give wording that shares its element with a tag something to be edited by.
     *
     * A line like `<strong>24x faster</strong> builds` marks only the bold part:
     * "builds" is a bare run of text with no element of its own, so there is
     * nothing to attach an id to and nothing to click. Half a sentence was
     * editable and the other half was not, with no way to tell which until you
     * tried. Wrapping each loose run in a span of its own makes the whole line
     * reachable while leaving the wording, the tags and the spacing as they were.
     *
     * Runs once per open and does nothing the second time: a wrapped run is no
     * longer loose.
     */
    function wrapLooseText(doc, wrapper) {
        var next = 1;
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-field]'), function(el) {
            var n = parseInt((el.getAttribute('data-vela-field') || '').slice(1), 10);
            if (n >= next) next = n + 1;
        });

        Array.prototype.forEach.call(wrapper.querySelectorAll('*'), function(el) {
            if (LOOSE_TEXT_SKIP[el.tagName] || el.hasAttribute('data-vela-field')) return;
            // Only where text sits BESIDE a tag. An element holding nothing but
            // words is already a field in its own right.
            if (!el.children.length) return;

            Array.prototype.slice.call(el.childNodes).forEach(function(node) {
                if (node.nodeType !== 3) return;

                // The spaces around the words are what separate them from the
                // tag beside them; taken into the span they would be trimmed
                // away on the first edit and the line would close up.
                var parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.nodeValue || '');
                if (!parts || !parts[2]) return;

                var span = doc.createElement('span');
                span.setAttribute('data-vela-field', 'f' + (next++));
                span.setAttribute('data-vela-field-kind', 'text');
                span.textContent = parts[2];

                var replacement = doc.createDocumentFragment();
                if (parts[1]) replacement.appendChild(doc.createTextNode(parts[1]));
                replacement.appendChild(span);
                if (parts[3]) replacement.appendChild(doc.createTextNode(parts[3]));
                el.replaceChild(replacement, node);
            });
        });

        return doc;
    }

    function hashString(value) {
        var hash = 0;
        for (var i = 0; i < (value || '').length; i++) {
            hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
        }
        return hash;
    }

    /**
     * Put the editor's live preview in the left pane.
     *
     * Block types render one flat form, so the preview arrives inside it; the
     * dialog is split in two, and this hands the preview to the pane that
     * scrolls on its own. Block types without a preview leave the pane empty,
     * and it hides itself so the form gets the whole width.
     */
    /**
     * Empty the preview pane before a new editor is rendered.
     *
     * The pane keeps the iframe that was moved into it, and the next editor
     * renders a second element with the same id. Document order then made
     * `#vela-html-preview` resolve to the STALE one: the new preview was
     * written into the iframe that was about to be thrown away, so opening a
     * section a second time showed an empty pane.
     */
    function clearEditorPreviewPane() {
        $('#block-edit-preview').empty().attr('hidden', 'hidden');
        // Back to an ordinary dialog until an editor says it has a preview.
        // Done here as well as below because the dialog is reused without
        // closing — the type picker becomes a block's form in place.
        $('#block-edit-modal .modal-dialog').removeClass('has-preview');
    }

    function moveEditorPreviewIntoPane() {
        var $pane = $('#block-edit-preview');
        if (!$pane.length) return;

        var $preview = $('#block-edit-content').find('#vela-html-preview');
        $pane.empty();

        if (!$preview.length) {
            $pane.attr('hidden', 'hidden');
            $('#block-edit-modal .modal-dialog').removeClass('has-preview');
            return;
        }

        // The height belonged to the old single-column dialog; in the pane it
        // fills whatever room the screen gives it.
        $preview.css({ height: '100%', marginBottom: 0 }).appendTo($pane);
        $pane.removeAttr('hidden');
        // Only an editor with something to look at needs the whole screen.
        $('#block-edit-modal .modal-dialog').addClass('has-preview');
    }

    function parseBlockHtml(html) {
        var doc = new DOMParser().parseFromString(
            '<div id="vela-root">' + stripEditorFurniture(html || '') + '</div>',
            'text/html'
        );

        // A stray toolbar saved into the markup renders as a floating bar on
        // the live page; it belongs to the editor and never to the block.
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-ui]'), function(el) {
            el.parentNode.removeChild(el);
        });

        return doc;
    }

    function serializeBlockHtml(doc) {
        var root = doc.getElementById('vela-root');
        return root ? root.innerHTML : '';
    }

    function fieldElements(doc) {
        return Array.prototype.slice.call(doc.querySelectorAll('[data-vela-field]'));
    }

    /** The page's own stylesheet, so the preview shows what a visitor sees. */
    function pageCustomCss() {
        var $css = $('#custom_css');
        return $css.length ? ($css.val() || '') : '';
    }

    /** The wording of one field, with its line breaks as newlines. */
    function fieldText(el) {
        if (!el.hasAttribute('data-vela-field-multiline')) {
            return (el.textContent || '').trim();
        }

        var holder = document.createElement('div');
        holder.innerHTML = (el.innerHTML || '').replace(/<br\s*\/?>/gi, '\n');
        return (holder.textContent || '').replace(/[ \t]+\n/g, '\n').trim();
    }

    /**
     * Write wording back into an element.
     *
     * textContent, never raw innerHTML: what is typed here is wording, not
     * markup, and must not be able to put tags into the page. A field that
     * held line breaks gets them back as <br> after escaping, so the only
     * markup that can appear is the break itself.
     */
    // What formatting a piece of wording is allowed to carry. Anything else a
    // browser or a paste puts there is unwrapped rather than dropped, so the
    // words survive even when the tag around them does not.
    var RICH_TAGS = { B: 1, STRONG: 1, I: 1, EM: 1, U: 1, S: 1, STRIKE: 1, BR: 1,
        A: 1, SUP: 1, SUB: 1, CODE: 1, MARK: 1 };
    var RICH_HREF = /^(https?:\/\/|mailto:|tel:|\/|#|\.\/|\.\.\/)/i;

    /**
     * Reduce edited wording to the formatting the editor is willing to keep.
     *
     * The preview is an editable copy of someone else's page: a paste brings
     * whatever was on the clipboard, and browsers still reach for style
     * attributes when asked to make something bold. Read here rather than
     * trusted, because this is the last point before it becomes the block.
     */
    /**
     * Take the toolbar's own text out of a page's wording.
     *
     * The bar reads \u25B2 Block \u2725 + \u00D7 — an up arrow, the name of the part, a
     * grip, a copy button and a close button. Caught by an earlier read it
     * ended up inside the words themselves, so a heading on a live page reads
     * "Tools▲✥×". As plain text there is nothing structural left to key on;
     * the glyphs together are specific enough to be safe.
     */
    // The up arrow is hidden when there is nothing above the part, and the
    // name is empty for an unnamed one, so only the grip and the close button
    // are always there. That pair is the signature.
    var EDITOR_FURNITURE = /\u25B2?(?:Block|Group|Section|Row)?\u2725\+?\u00D7/g;

    function stripEditorFurniture(value) {
        return String(value === null || value === undefined ? '' : value).replace(EDITOR_FURNITURE, '');
    }

    function sanitizeRichHtml(html) {
        var box = document.createElement('div');
        box.innerHTML = html === null || html === undefined ? '' : String(html);

        Array.prototype.slice.call(box.querySelectorAll('script,style,iframe,object,embed,[data-vela-ui]'))
            .forEach(function(el) { el.parentNode.removeChild(el); });

        // The preview's own toolbar sits inside the part it belongs to, so a
        // read that catches it writes "Block✥×" into the page's wording — and
        // it is saved as plain text, where nothing downstream can tell it from
        // something a person typed.
        box.innerHTML = stripEditorFurniture(box.innerHTML);

        // Deepest first, so unwrapping a parent cannot leave a child unchecked.
        var all = Array.prototype.slice.call(box.querySelectorAll('*')).reverse();
        all.forEach(function(el) {
            if (!RICH_TAGS[el.tagName]) {
                while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
                el.parentNode.removeChild(el);
                return;
            }

            var href = el.tagName === 'A' ? (el.getAttribute('href') || '') : '';
            Array.prototype.slice.call(el.attributes).forEach(function(attr) {
                el.removeAttribute(attr.name);
            });
            if (href && RICH_HREF.test(href)) el.setAttribute('href', href);
        });

        return box.innerHTML;
    }

    /** The wording of a field as markup, kept to what is allowed. */
    function fieldHtml(el) {
        return sanitizeRichHtml(el.innerHTML || '');
    }

    function setFieldHtml(el, html) {
        el.innerHTML = sanitizeRichHtml(html);
    }

    /** The same wording with its formatting taken off, for the form beside it. */
    function plainFromHtml(html, multiline) {
        var holder = document.createElement('div');
        holder.innerHTML = multiline
            ? String(html === null || html === undefined ? '' : html).replace(/<br\s*\/?>/gi, '\n')
            : String(html === null || html === undefined ? '' : html);
        var text = holder.textContent || '';
        return multiline ? text.replace(/[ \t]+\n/g, '\n').trim() : text.replace(/\s+/g, ' ').trim();
    }

    function setFieldText(el, value) {
        value = value === null || value === undefined ? '' : String(value);

        if (!el.hasAttribute('data-vela-field-multiline')) {
            el.textContent = value;
            return;
        }

        var escaper = document.createElement('div');
        escaper.textContent = value;
        el.innerHTML = escaper.innerHTML.replace(/\r?\n/g, '<br>');
    }

    function fieldLabel(el, kinds) {
        var tag = el.tagName.toLowerCase();
        if (kinds.indexOf('control') > -1) {
            var what = tag === 'textarea' ? 'Message box' : (tag === 'select' ? 'Dropdown' : 'Field');
            var named = el.getAttribute('name') || el.getAttribute('id') || '';
            return named ? what + ' — ' + named.replace(/[-_]/g, ' ') : what;
        }
        if (kinds.indexOf('image') > -1) return 'Image';
        if (/^h[1-6]$/.test(tag)) return 'Heading ' + tag.slice(1);
        if (tag === 'button' || (kinds.indexOf('link') > -1 && kinds.indexOf('text') > -1)) return 'Button / link';
        if (kinds.indexOf('link') > -1) return 'Link';
        if (tag === 'li') return 'List item';
        // Last, so that a bullet is still called a bullet: every child of a
        // row is a card, and a plain <ul> is a row like any other. Before the
        // children of a row were named, a card fell through to "Text" and read
        // as a stray paragraph among the ones inside it.
        if (el.hasAttribute('data-vela-card')) return 'Card';
        return 'Text';
    }

    /**
     * What the folded-away list of fields should call itself.
     *
     * It said "All wording in this section", and the pictures are in there
     * too — so somebody looking for the hero's background read the label,
     * concluded pictures were not on offer, and never opened it. Saying what
     * is actually inside costs one count.
     */
    function everythingInHereLabel(doc) {
        var els = fieldElements(doc);
        var pictures = els.filter(function(el) {
            return (el.getAttribute('data-vela-field-kind') || '').split(/\s+/).indexOf('image') > -1;
        }).length;
        var words = els.length - pictures;

        if (!pictures) return 'All wording in this section (' + words + ')';
        if (!words) return pictures === 1 ? 'The picture in this section' : 'The ' + pictures + ' pictures in this section';

        return 'All wording and pictures in this section (' + words + ' + ' +
            pictures + (pictures === 1 ? ' picture' : ' pictures') + ')';
    }

    function renderImportedFields(doc, root) {
        var els = fieldElements(doc);
        if (root && !root.hasAttribute('data-vela-block')) {
            // Only what is inside the part being worked on. A page's worth of
            // wording in one list — 257 rows on a pricing section — is a form
            // to hunt through, not a way to change a heading.
            els = els.filter(function(el) { return root === el || root.contains(el); });
        }
        if (!els.length) return '';

        var out = '<div id="vela-field-list">';
        els.forEach(function(el, i) {
            var id = el.getAttribute('data-vela-field');
            var kinds = (el.getAttribute('data-vela-field-kind') || '').split(/\s+/);
            var label = fieldLabel(el, kinds);
            var isHidden = _htmlHidden.indexOf(id) > -1;
            out += '<div class="form-group mb-3 pb-2" style="border-bottom:1px solid #f1f3f5;' + (isHidden ? 'opacity:.5;' : '') + '" data-field="' + escHtml(id) + '">' +
                '<div class="d-flex align-items-center justify-content-between mb-1">' +
                    '<label class="mb-0" style="font-size:.8rem;text-transform:uppercase;letter-spacing:.03em;color:#6c757d;">' + escHtml(label) + '</label>' +
                    '<button type="button" class="btn btn-link btn-sm p-0 vela-field-visibility" data-target="' + escHtml(id) + '" ' +
                        'title="' + (isHidden ? 'Show this again' : 'Do not show this') + '">' +
                        '<i class="fas ' + (isHidden ? 'fa-eye-slash' : 'fa-eye') + '"></i>' +
                    '</button>' +
                '</div>';

            if (kinds.indexOf('image') > -1) {
                var src = el.getAttribute('src') || '';
                out += '<div class="d-flex align-items-center" style="gap:10px;">' +
                    '<img class="vela-field-thumb" src="' + escHtml(src) + '" style="width:64px;height:64px;object-fit:contain;background:#f8f9fa;border:1px solid #e9ecef;border-radius:4px;">' +
                    '<div class="flex-grow-1">' +
                        '<input type="text" class="form-control form-control-sm vela-field-src" value="' + escHtml(src) + '">' +
                        '<input type="text" class="form-control form-control-sm mt-1 vela-field-alt" value="' + escHtml(el.getAttribute('alt') || '') + '" placeholder="Alt text">' +
                    '</div>' +
                    '<button type="button" class="btn btn-outline-info btn-sm vela-field-browse" style="white-space:nowrap;"><i class="fas fa-images"></i> Browse</button>' +
                '</div>';

                // How big the picture runs. A width in per cent of the space it
                // sits in rather than in pixels: the same number then means the
                // same thing on a phone, and a picture cannot be dragged wider
                // than the column holding it.
                var width = imageWidth(el);
                out += '<div class="d-flex align-items-center mt-2" style="gap:8px;">' +
                    '<i class="fas fa-compress-arrows-alt text-muted" style="font-size:.75rem;"></i>' +
                    '<input type="range" class="form-range flex-grow-1 vela-field-width" min="10" max="100" step="5" value="' + width + '">' +
                    '<span class="text-muted vela-field-width-readout" style="font-size:.75rem;min-width:3.2em;text-align:right;">' + width + '%</span>' +
                '</div>';
            }

            if (kinds.indexOf('control') > -1) {
                out += '<input type="text" class="form-control form-control-sm vela-field-placeholder" ' +
                    'value="' + escHtml(el.getAttribute('placeholder') || '') + '" placeholder="Hint shown inside the field">';
            }

            if (kinds.indexOf('text') > -1) {
                var multiline = el.hasAttribute('data-vela-field-multiline');
                var text = fieldText(el);
                out += (multiline || text.length > 70
                    ? '<textarea class="form-control form-control-sm vela-field-text" rows="' + (multiline ? 2 : 3) + '">' + escHtml(text) + '</textarea>'
                    + (multiline ? '<small class="text-muted">Each new line becomes a line break.</small>' : '')
                    : '<input type="text" class="form-control form-control-sm vela-field-text" value="' + escHtml(text) + '">');
            }

            // A link box on everything that can carry one, not only on what was
            // already an <a>. A card, a bullet, a heading and a picture could
            // not be made to go anywhere before this.
            if (kinds.indexOf('link') > -1 || kinds.indexOf('linkable') > -1) {
                var anchor = linkAnchor(el);
                var href = anchor ? (anchor.getAttribute('href') || '') : '';
                var newTab = anchor ? anchor.getAttribute('target') === '_blank' : false;

                out += '<div class="input-group input-group-sm mt-1">' +
                    '<div class="input-group-prepend"><span class="input-group-text"><i class="fas fa-link"></i></span></div>' +
                    '<input type="text" class="form-control vela-field-href" value="' + escHtml(href) + '" placeholder="/contact-us">' +
                    '</div>' +
                    '<div class="form-check mt-1" style="font-size:.8rem;">' +
                        '<input type="checkbox" class="form-check-input vela-field-newtab" id="newtab-' + escHtml(id) + '"' + (newTab ? ' checked' : '') + '>' +
                        '<label class="form-check-label text-muted" for="newtab-' + escHtml(id) + '">Open in a new tab</label>' +
                    '</div>';
            }

            out += '</div>';
        });

        return out + '</div>';
    }

    /**
     * The <a> carrying this element's link, if it has one.
     *
     * Either the element IS the link, or it was wrapped in one here — a wrap
     * this code made is marked, so a card sitting inside somebody else's <a>
     * is not mistaken for one and unwrapped out from under them.
     */
    function linkAnchor(el) {
        if (el.tagName.toLowerCase() === 'a') return el;
        var parent = el.parentNode;
        return parent && parent.tagName && parent.tagName.toLowerCase() === 'a'
            && parent.hasAttribute('data-vela-link-wrap') ? parent : null;
    }

    /**
     * Put a link on an element, take one off, or point it somewhere else.
     *
     * Where the element is not already an <a> it is wrapped in one. The wrapper
     * is display:contents, so it draws no box of its own: a card wrapped this
     * way stays the grid item it was, which it would not if the anchor sat
     * between it and the row. Colour and underline are inherited for the same
     * reason — a whole card turning blue is not what anyone meant by making it
     * clickable.
     */
    function applyLink(el, href, newTab) {
        var anchor = linkAnchor(el);

        if (!href) {
            if (!anchor) return;
            if (anchor === el) {
                anchor.removeAttribute('href');
                anchor.removeAttribute('target');
                anchor.removeAttribute('rel');
                return;
            }
            while (anchor.firstChild) anchor.parentNode.insertBefore(anchor.firstChild, anchor);
            anchor.parentNode.removeChild(anchor);
            return;
        }

        if (!anchor) {
            // An <a> inside an <a> is not repaired by the browser: it closes
            // the outer one early and the rest of the card stops responding.
            // The outer link wins, since it is the one holding this element.
            for (var node = el.parentNode; node && node.tagName; node = node.parentNode) {
                if (node.tagName.toLowerCase() === 'a') return;
            }

            anchor = el.ownerDocument.createElement('a');
            anchor.setAttribute('data-vela-link-wrap', '1');
            anchor.setAttribute('style', 'display:contents;color:inherit;text-decoration:inherit;');
            el.parentNode.insertBefore(anchor, el);
            anchor.appendChild(el);
        }

        anchor.setAttribute('href', href);

        if (newTab) {
            anchor.setAttribute('target', '_blank');
            // A page opened in a new tab can reach back at the one that opened
            // it through window.opener unless this says otherwise.
            anchor.setAttribute('rel', 'noopener noreferrer');
        } else {
            anchor.removeAttribute('target');
            anchor.removeAttribute('rel');
        }
    }

    /** The width the slider shows: what was set here, or the full width. */
    function imageWidth(el) {
        var found = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)%/i.exec(el.getAttribute('style') || '');
        return found ? Math.round(parseFloat(found[1])) : 100;
    }

    /**
     * How wide the picture runs, as a share of the space it sits in.
     *
     * Per cent rather than pixels so that the same setting means the same thing
     * on a phone, and so a picture can never be made wider than the column
     * holding it. At full width the setting is removed rather than written, so
     * the section's own stylesheet is back in charge.
     */
    function applyImageWidth(el, percent) {
        if (!(percent >= 10 && percent <= 100)) return;

        var style = (el.getAttribute('style') || '')
            .replace(/(?:^|;)\s*(?:width|height)\s*:[^;]*/gi, '')
            .replace(/^\s*;+|;+\s*$/g, '');

        if (percent >= 100) {
            if (style) el.setAttribute('style', style);
            else el.removeAttribute('style');
            return;
        }

        el.setAttribute('style', (style ? style + ';' : '') + 'width:' + percent + '%;height:auto');
    }

    /** Copy what is in the form back into the parsed markup. */
    function applyImportedFields(doc) {
        $('#vela-field-list > [data-field]').each(function() {
            var $row = $(this);
            var el = doc.querySelector('[data-vela-field="' + $row.data('field') + '"]');
            if (!el) return;

            var $src = $row.find('.vela-field-src');
            if ($src.length) {
                el.setAttribute('src', $src.val());
                el.setAttribute('alt', $row.find('.vela-field-alt').val() || '');
            }
            var $text = $row.find('.vela-field-text');
            if ($text.length) {
                // Two ways in, and they must not fight. The preview leaves the
                // formatted markup on the row; the box beside it holds the same
                // wording with the formatting taken off. While those still
                // agree the markup is what counts, and the moment someone types
                // in the box they stop agreeing — which is the signal that the
                // wording was rewritten there, formatting and all.
                var rich = $row.attr('data-html');
                var multiline = el.hasAttribute('data-vela-field-multiline');
                if (rich !== undefined && plainFromHtml(rich, multiline) === $text.val()) {
                    setFieldHtml(el, rich);
                } else {
                    $row.removeAttr('data-html');
                    setFieldText(el, $text.val());
                }
            }

            var $href = $row.find('.vela-field-href');
            if ($href.length) applyLink(el, $.trim($href.val() || ''), $row.find('.vela-field-newtab').is(':checked'));

            var $width = $row.find('.vela-field-width');
            if ($width.length) applyImageWidth(el, parseInt($width.val(), 10));

            var $placeholder = $row.find('.vela-field-placeholder');
            if ($placeholder.length) {
                if ($placeholder.val()) el.setAttribute('placeholder', $placeholder.val());
                else el.removeAttribute('placeholder');
            }
        });

        return doc;
    }

    /**
     * What the preview treats as one part of the section.
     *
     * One answer shared by everything the preview offers — dragging a part,
     * taking one out — because pointing at a card and getting two different
     * answers depending on which control you reach for is the feature failing.
     *
     * This runs in the preview, which is its own window, so it is carried
     * there as source text rather than shared as functions.
     */
    var PREVIEW_PART_HELPERS =
        // The design panel keeps its rules in a <style> inside the wrapper, and
        // the preview adds a toolbar of its own; counting raw children would
        // read either as part of the section. Only what a reader would call a
        // part counts here. Positions still travel as raw child indices, which
        // is what the block's own document is indexed by.
        'function parts(el){return Array.prototype.filter.call(el.children,function(c){' +
            'var t=c.tagName;' +
            'return t!=="STYLE"&&t!=="SCRIPT"&&!c.hasAttribute("data-vela-ui");});}' +
        // The part under the pointer, and the run of siblings it belongs to.
        //
        // A pointer lands on the innermost element it can — the span inside a
        // heading, the <strong> inside a card. What someone means by "this
        // part" is the outermost thing that still has something beside it, so
        // the climb stops at the first element whose parent holds more than one
        // part. Wording being edited is never taken apart further than the
        // field itself.
        // A section can be one heading and nothing else — a hero, nine wrappers
        // deep around a single <h1>. Nothing there has a sibling, so the climb
        // finds no part and the heading, the only thing in the section, could
        // not be pointed at. The lone content of such a chain is that section's
        // one part.
        // Boxes only on the way down. Counting a heading as one more box steps
        // into it, and a headline broken over two lines makes the <br> inside
        // it the section's one part — so the heading itself answered to nothing.
        'var BOX=/^(DIV|SECTION|MAIN|ARTICLE|HEADER|FOOTER|ASIDE|NAV|FORM|FIGURE|UL|OL|DL|TABLE|TBODY|TR)$/;' +
        'var solo=root;' +
        'while(parts(solo).length===1&&BOX.test(parts(solo)[0].tagName)' +
            '&&parts(parts(solo)[0]).length)solo=parts(solo)[0];' +
        'solo=parts(solo).length===1?parts(solo)[0]:null;' +
        'function partAt(node){' +
            'var el=node&&node.closest?(node.closest("[data-vela-editable]")||node):node;' +
            'while(el&&el!==root){' +
                'var up=el.parentElement;if(!up)return null;' +
                'if((up===root||root.contains(up))&&parts(up).length>=2)return el;' +
                'el=up;}' +
            'return (solo&&node&&solo.contains(node))?solo:null;}' +
        'function pathOf(el){var path=[];' +
            'while(el&&el!==root){var up=el.parentElement;if(!up)return null;' +
            'path.unshift(Array.prototype.indexOf.call(up.children,el));el=up;}' +
            'return el===root?path.join("/"):null;}' +
        'function nodeAt(path){var node=root;' +
            'var steps=String(path).split("/").filter(function(s){return s!=="";});' +
            'for(var i=0;i<steps.length;i++){node=node.children[parseInt(steps[i],10)];if(!node)return null;}' +
            'return node;}';

    /**
     * Where the preview gets SortableJS from.
     *
     * The preview is its own document, so the copy the editor page already
     * loaded is not in scope there. Reading the tag the page used keeps one
     * source of truth: a site that self-hosts the library gets its own copy in
     * the preview too, rather than one quietly coming from a CDN.
     */
    function sortableScriptUrl() {
        var tag = document.querySelector('script[src*="Sortable"]');
        return tag ? tag.src : 'https://cdn.jsdelivr.net/npm/sortablejs@1.15.0/Sortable.min.js';
    }

    /**
     * Fold the form back into the block and put the result where saving reads it.
     *
     * Separate from drawing the preview because typing in the preview must not
     * redraw it: the document is replaced wholesale, which throws the caret to
     * the top of the section between one letter and the next. The wording still
     * has to reach the field the block is saved from, though, or an inline edit
     * would look right on screen and be gone after Save.
     */
    function writeImportedHtml() {
        if (!_htmlDoc) return '';
        var html = serializeBlockHtml(applyDesign(applyImportedFields(_htmlDoc), collectDesign()));
        $('#html-content').val(html);
        // Every change to the section passes through here — typing in the
        // preview, a drag, a design choice, a part left out — so this is where
        // the section's undo steps come from.
        noteBlockHistory();
        return html;
    }

    function refreshImportedPreview() {
        var $frame = $('#vela-html-preview');
        if (!$frame.length || !_htmlDoc) return;

        var html = writeImportedHtml();

        // Everything the preview offers is on from the moment it opens. It used
        // to be three modes behind two buttons, so rearranging meant leaving
        // whatever you were doing, pressing a button, and pressing it again to
        // get back — for a section you can see and want to change.
        //
        // The gestures are kept apart by what they act on rather than by a
        // mode: wording answers to the caret, a part answers to the small bar
        // that appears at its corner when the pointer is over it.
        var previewCss = '<style>' +
            '[data-vela-editable]{outline:1px dashed rgba(50,31,219,.35);outline-offset:2px;cursor:text}' +
            '[data-vela-editable]:hover{outline-color:rgba(50,31,219,.75)}' +
            '[data-vela-editable]:focus{outline:2px solid #321fdb;outline-offset:2px;' +
                'background:rgba(50,31,219,.05)}' +
            '[data-vela-pick-image]{cursor:pointer}' +
            '[data-vela-pick-image]:hover{outline:2px solid #321fdb;outline-offset:-2px}' +
            // A picture lying under the section's own words gets no :hover of
            // its own — the pointer is over the heading, not over it — so the
            // one it can be reached through is marked from script instead.
            '[data-vela-pick-under]{outline:2px solid #321fdb;outline-offset:-2px;cursor:pointer}' +
            // Dashed while merely pointed at, solid once held, so it is clear
            // which one a drag or a delete would act on.
            '[data-vela-hot]{outline:2px dashed #0d6efd !important;outline-offset:-2px}' +
            // And it must hold still while it is being worked on. A design
            // that lifts a card on hover — `transform:translateY(-4px)`, which
            // is on half the sections here — moves the very thing the pointer
            // is reaching for, and worse: a transformed element becomes the
            // containing block for a `position:fixed` child, so the bar below,
            // which lives INSIDE the part, stopped being placed against the
            // page at all. Measured in Chrome on a 4px lift: the bar landed
            // 100px right and 96px down, nowhere near the card, so it could
            // not be pointed at and nothing could be dragged.
            '[data-vela-hot],[data-vela-pinned]{transform:none !important;' +
                'transition:none !important;animation-play-state:paused !important}' +
            '[data-vela-pinned]{outline:2px solid #0d6efd !important;outline-offset:-2px;' +
                'background:rgba(13,110,253,.04)}' +
            '.vela-drag-ghost{opacity:.35}' +
            // Where the drop will land. Reordering among siblings needed no
            // such thing — the answer was "where it already is" — but once a
            // card can leave its row, nothing else on the page says which box
            // is about to take it.
            '[data-vela-drop]{outline:2px dashed #198754 !important;outline-offset:-2px;' +
                'background:rgba(25,135,84,.06)}' +
            // The bar is fixed, so it sits over the section without taking part
            // in its layout — a card that suddenly grew a toolbar in the flow
            // would reflow the very thing being pointed at.
            '[data-vela-ui]{position:fixed;z-index:2147483647;display:flex;gap:2px;' +
                'font:12px/1 system-ui,sans-serif}' +
            '[data-vela-ui] button,[data-vela-ui] .vela-grip{width:22px;height:22px;padding:0;border:0;' +
                'cursor:pointer;color:#fff;background:#0d6efd;border-radius:3px;text-align:center;' +
                'font:13px/22px system-ui,sans-serif;-webkit-user-select:none;user-select:none}' +
            '.vela-fmt{gap:2px}' +
            '.vela-fmt button{width:26px;height:26px;background:#212529;font:13px/26px system-ui,sans-serif}' +
            '.vela-fmt button b,.vela-fmt button i,.vela-fmt button u,.vela-fmt button s{font-size:13px}' +
            '[data-vela-ui] .vela-name{height:22px;padding:0 7px;background:#0d6efd;color:#fff;' +
                'border-radius:3px;font:11px/22px system-ui,sans-serif;white-space:nowrap;' +
                '-webkit-user-select:none;user-select:none}' +
            '[data-vela-ui] button.vela-drop{background:#dc3545}' +
            // The little menu the picture button opens. Laid out as a column
            // of full words rather than more glyphs: these are three different
            // outcomes, not three more tools, and a row of icons would be a
            // guess for each of them.
            '.vela-menu{flex-direction:column;gap:2px;align-items:stretch}' +
            '.vela-menu button{width:auto;height:auto;padding:5px 10px;text-align:left;' +
                'font:12px/1.3 system-ui,sans-serif;background:#212529;white-space:nowrap}' +
            '.vela-menu button:hover{background:#0d6efd}' +
            '[data-vela-ui] .vela-grip{cursor:grab}' +
            // The copied form's controls are real: they take typing that goes
            // nowhere. Harmless while nothing here was editable, misleading now
            // that the wording around them is.
            '[data-vela-block] input,[data-vela-block] select,[data-vela-block] textarea' +
                '{pointer-events:none}' +
            '</style>';

        var previewJs =
            '<script src="' + escHtml(sortableScriptUrl()) + '"><\/script>' +
            '<script>(function(){' +
                'var root=document.querySelector("[data-vela-block]");if(!root)return;' +
                'var picked=' + JSON.stringify(_htmlSelected) + ';' +
                'var pickedHold=' + JSON.stringify(_htmlSelectedHold) + ';' +

                // A link put on a part wraps it in an <a style="display:contents">
                // so the part keeps its own place in the grid. An element with
                // display:contents HAS NO BOX — getBoundingClientRect() is all
                // zeros — and Sortable decides where a drop lands by comparing
                // the boxes of the list's children.
                //
                // Measured: six cards in a three-column grid. Plain, dragging
                // the first onto the fourth gives 234156, which is where it was
                // dropped. With each card wrapped in that anchor it gives
                // 234561 — the card goes to the END of the list wherever it is
                // released. In a two-card row "the end" and "swapped" are the
                // same thing, which is why sideways looked like it worked and
                // moving to another row never did.
                //
                // So the wrapper is given back a box, in the preview only: the
                // parent's own display, which measures pixel-identical to
                // display:contents inside a grid or a flex row, and block where
                // what it wraps is not inline. The saved markup is untouched.
                'function boxWrappers(){' +
                    'Array.prototype.forEach.call(root.querySelectorAll("[data-vela-link-wrap]"),function(a){' +
                        'if(!a.parentElement||!a.firstElementChild)return;' +
                        'var pd=getComputedStyle(a.parentElement).display;' +
                        'var cd=getComputedStyle(a.firstElementChild).display;' +
                        'var d=(pd==="grid"||pd==="inline-grid")?"grid":' +
                            '((pd==="flex"||pd==="inline-flex")?"flex":' +
                            '((cd==="inline"||cd==="inline-block")?"":"block"));' +
                        'if(d)a.style.display=d;' +
                    '});}' +
                'boxWrappers();' +

                // A picture and a link are draggable by the browser itself,
                // and that drag swallows the mouse events Sortable's fallback
                // is listening for: the drag started — the item took
                // sortable-chosen, a fallback clone appeared — and then never
                // finished, leaving the classes on and the clone in the
                // markup. Measured: three pictures came out 1,2,3 with a
                // stray fourth; with the native drag off, 2,3,1, which is
                // where it was dropped.
                'Array.prototype.forEach.call(root.querySelectorAll("img,a"),function(el){' +
                    'el.setAttribute("draggable","false");});' +

                // "Click a picture to swap it" is a listener ON the <img>, and
                // a hero's background picture is an absolutely positioned
                // <img> UNDER the heading, the overlay and the buttons — so
                // there is no point on it where a click reaches it, and the
                // one picture on the page that most wants changing was the one
                // that could not be. Every AI-built hero is shaped this way.
                //
                // So anywhere a click lands on nothing editable, the stack at
                // that point is searched for a picture. Defined before the
                // part helpers because they consult it too: clicking the sky
                // should select the picture, not the box it happens to be in.
                'function pictureUnder(x,y){' +
                    'var stack=document.elementsFromPoint?document.elementsFromPoint(x,y):[];' +
                    'for(var i=0;i<stack.length;i++){' +
                        'if(stack[i].hasAttribute&&stack[i].hasAttribute("data-vela-pick-image"))return stack[i];}' +
                    'return null;}' +
                'function pictureBehind(e){' +
                    'var t=e.target;' +
                    'if(!t||!t.closest)return null;' +
                    'if(t.closest("[data-vela-ui]")||t.closest("[data-vela-field]"))return null;' +
                    'return pictureUnder(e.clientX,e.clientY);}' +

                PREVIEW_PART_HELPERS +

                // --- the wording ------------------------------------------
                // Read from a copy with the editor's own furniture taken out.
                // Moving the one bar aside and putting it back worked until
                // something else of the editor's was inside too, and what it
                // missed was saved as plain text — a heading on a live page
                // reading "Tools▲✥×", with nothing left to tell it from words
                // somebody typed.
                'function send(el){' +
                    'var multi=el.hasAttribute("data-vela-field-multiline");' +
                    'var copy=el.cloneNode(true);' +
                    'Array.prototype.forEach.call(copy.querySelectorAll("[data-vela-ui]"),' +
                        'function(ui){ui.parentNode.removeChild(ui);});' +
                    'var html=copy.innerHTML;' +
                    'window.parent.postMessage({velaText:{' +
                        'field:el.getAttribute("data-vela-field"),html:html,multiline:multi}},"*");}' +
                'var timer=null;' +
                'Array.prototype.forEach.call(root.querySelectorAll("[data-vela-field]"),function(el){' +
                    'var kinds=(el.getAttribute("data-vela-field-kind")||"").split(/\\s+/);' +
                    // A picture answers a click the way everything else does:
                    // it gets chosen, and the panel beside the preview shows
                    // that picture's own row — its thumbnail, its alt text,
                    // how wide it runs, and the button that opens the media
                    // library. It used to open the library on the spot, so a
                    // click meant to select a picture, or to start dragging
                    // one, was answered by a dialog nobody asked for.
                    // Double-click still goes straight there.
                    'if(kinds.indexOf("image")>-1){' +
                        'el.setAttribute("data-vela-pick-image","");' +
                        'el.addEventListener("dblclick",function(e){e.preventDefault();e.stopPropagation();' +
                            'window.parent.postMessage({velaImage:{' +
                                'field:el.getAttribute("data-vela-field")}},"*");});' +
                        'return;}' +
                    'if(kinds.indexOf("text")===-1)return;' +
                    'el.setAttribute("data-vela-editable","");' +
                    // Pasting into a plain contenteditable brings the source
                    // page's markup with it; plaintext-only keeps the section's
                    // own styling. Not everywhere supports it, hence the check.
                    // Rich, not plaintext-only: bold, italic and links are the
                    // point. What comes back is cut down to a short list of
                    // inline tags on the way out, so a paste cannot bring the
                    // clipboard's styling into the section.
                    'el.contentEditable="true";' +
                    'el.addEventListener("keydown",function(e){' +
                        'if(e.key==="Enter"&&!el.hasAttribute("data-vela-field-multiline"))e.preventDefault();});' +
                    'el.addEventListener("input",function(){' +
                        // The wording itself is held back a moment so the
                        // section is not rebuilt on every keystroke, but the
                        // fact that someone is typing has to leave immediately:
                        // clicking Cancel a moment later closes the dialog in
                        // the same tick, and a message still sitting behind the
                        // debounce arrives to an empty room.
                        'window.parent.postMessage({velaTouched:true},"*");' +
                        'clearTimeout(timer);timer=setTimeout(function(){send(el);},250);});' +
                    // One pending timer covers every field, so moving to the
                    // next one would cancel the last edit before it was sent.
                    'el.addEventListener("blur",function(){clearTimeout(timer);send(el);});' +
                '});' +

                // A copied section is full of real links, and following one
                // leaves the editor showing somebody else's page.
                'document.addEventListener("click",function(e){' +
                    'var a=e.target&&e.target.closest?e.target.closest("a"):null;' +
                    'if(a)e.preventDefault();' +
                '},true);' +

                // A picture lying under the section's own words is reached the
                // same way as one in the open: a click chooses it — the
                // handler further down does that — and a double-click asks to
                // change it.
                'document.addEventListener("dblclick",function(e){' +
                    'var img=pictureBehind(e);' +
                    'if(!img)return;' +
                    'e.preventDefault();' +
                    'window.parent.postMessage({velaImage:{' +
                        'field:img.getAttribute("data-vela-field")}},"*");' +
                '});' +
                // And say so before the click: without this the picture gives
                // no sign it can be reached, which is indistinguishable from
                // it not being reachable at all.
                'var under=null;' +
                'document.addEventListener("mousemove",function(e){' +
                    'var img=pictureBehind(e);' +
                    'if(img===under)return;' +
                    'if(under)under.removeAttribute("data-vela-pick-under");' +
                    'under=img;' +
                    'if(under)under.setAttribute("data-vela-pick-under","");' +
                '});' +

                // --- formatting the selected words ------------------------
                //
                // A bar that appears over a selection, the way one does in a
                // word processor. Styling a whole paragraph is a different job
                // from making three words of it bold, and only the element as a
                // whole could be reached before.
                'try{document.execCommand("styleWithCSS",false,false);}catch(err){}' +
                'var fmt=document.createElement("div");' +
                'fmt.setAttribute("data-vela-ui","");fmt.setAttribute("contenteditable","false");' +
                'fmt.className="vela-fmt";fmt.style.display="none";' +
                'fmt.innerHTML=' +
                    '\'<button data-cmd="bold" title="Bold"><b>B</b></button>\'+' +
                    '\'<button data-cmd="italic" title="Italic"><i>I</i></button>\'+' +
                    '\'<button data-cmd="underline" title="Underline"><u>U</u></button>\'+' +
                    '\'<button data-cmd="strikeThrough" title="Strikethrough"><s>S</s></button>\'+' +
                    '\'<button data-cmd="link" title="Link">&#128279;</button>\'+' +
                    '\'<button data-cmd="removeFormat" title="Clear formatting">&#10005;</button>\';' +
                'document.body.appendChild(fmt);' +

                'function editableOfSelection(){' +
                    'var s=document.getSelection();' +
                    'if(!s||!s.rangeCount||s.isCollapsed)return null;' +
                    'var node=s.anchorNode;' +
                    'node=node&&node.nodeType===1?node:(node?node.parentElement:null);' +
                    'return node&&node.closest?node.closest("[data-vela-editable]"):null;}' +

                'function placeFmt(){' +
                    'var host=editableOfSelection();' +
                    'if(!host){fmt.style.display="none";return;}' +
                    'var r=document.getSelection().getRangeAt(0).getBoundingClientRect();' +
                    'if(!r||(!r.width&&!r.height)){fmt.style.display="none";return;}' +
                    'fmt.style.display="flex";' +
                    'fmt.style.left=Math.max(2,r.left)+"px";' +
                    'fmt.style.top=Math.max(2,r.top-30)+"px";}' +

                'document.addEventListener("selectionchange",placeFmt);' +
                'window.addEventListener("scroll",placeFmt,true);' +

                // Pressing the bar must not take the selection away, which is
                // the very thing the command is about to act on.
                'fmt.addEventListener("mousedown",function(e){e.preventDefault();});' +
                'fmt.addEventListener("click",function(e){' +
                    'var btn=e.target&&e.target.closest?e.target.closest("[data-cmd]"):null;' +
                    'if(!btn)return;' +
                    'e.preventDefault();e.stopPropagation();' +
                    'var host=editableOfSelection();if(!host)return;' +
                    'var cmd=btn.getAttribute("data-cmd");' +
                    'if(cmd==="link"){' +
                        'var current="";' +
                        'var a=document.getSelection().anchorNode;' +
                        'a=a&&a.nodeType===1?a:(a?a.parentElement:null);' +
                        'a=a&&a.closest?a.closest("a"):null;' +
                        'if(a)current=a.getAttribute("href")||"";' +
                        'var url=window.prompt("Link address",current||"https://");' +
                        'if(url===null)return;' +
                        'if(url==="")document.execCommand("unlink",false,null);' +
                        'else document.execCommand("createLink",false,url);' +
                    '}else{document.execCommand(cmd,false,null);}' +
                    'send(host);placeFmt();' +
                '});' +

                // --- the parts --------------------------------------------
                'if(!window.Sortable){window.parent.postMessage({velaMoveUnavailable:1},"*");return;}' +

                'var bar=document.createElement("div");' +
                'bar.setAttribute("data-vela-ui","");bar.style.display="none";' +
                // Inside a contenteditable heading the bar is otherwise part of
                // what is being typed: the caret can land between its buttons
                // and a select-all takes it with the words.
                'bar.setAttribute("contenteditable","false");' +
                // The pointer picks the innermost part it is over, which is the
                // heading rather than the card holding it. Reaching the card by
                // aiming at its padding is a game of a few pixels, so the bar
                // carries the way out to whatever encloses the current part.
                'bar.innerHTML=' +
                    '\'<button class="vela-up" title="Select what holds this">&#9650;</button>\'+' +
                    // Naming what is held is the difference between a drag that
                    // does nothing and one that does what was meant: clicking
                    // the middle of a column lands on the heading inside it,
                    // and dragging that reorders within the column while the
                    // columns sit still, with nothing on screen to say why.
                    '\'<span class="vela-name"></span>\'+' +
                    // A span, not a button: the browser will not begin a
                    // native drag from inside a button, so the grip pressed
                    // like a control and moved nothing.
                    '\'<span class="vela-grip" title="Drag to move this">&#10021;</span>\'+' +
                    '\'<button class="vela-copy" title="Add another one like this">+</button>\'+' +
                    // Every other way of getting a picture into a section
                    // needed one to already be there: click a picture to swap
                    // it, or copy a whole card that has one and rewrite it. A
                    // card with no picture had no route at all short of typing
                    // an <img> into the HTML by hand — and one typed there
                    // renders but cannot be edited, because the marks the form
                    // reads are only added when a section is imported.
                    '\'<button class="vela-picture" title="Put a picture in this">&#128444;</button>\'+' +
                    '\'<button class="vela-drop" title="Leave this out">&times;</button>\';' +
                'document.body.appendChild(bar);' +

                // A part chosen by pointing at it is only chosen for as long as
                // the pointer stays still — reaching for the grip already means
                // crossing other parts. Clicking one holds it: the bar stays on
                // it, and the choice outlives the redraw a drag causes, so the
                // same part can be moved twice without hunting for it again.
                'var hot=null,list=null,dragging=false,pinned=null;' +

                // Elements whose children are never rendered. The bar lives
                // INSIDE the part it belongs to, because Sortable only accepts
                // a handle that descends from the item being dragged — and put
                // inside a picture it is in the DOM and invisible. Measured:
                // appended, img.children.length 1, and a rect of 0,0,0,0. So
                // two pictures in a card had no grip to move them by, no
                // buttons, nothing: the whole bar was there and unseeable.
                //
                // For those the bar goes on the body instead, and the picture
                // itself becomes what Sortable drags — the handle below also
                // accepts the marked element. A press that does not travel the
                // three pixels of fallbackTolerance is still the click that
                // swaps the picture, so nothing is taken away by it.
                'var REPLACED=/^(IMG|VIDEO|IFRAME|CANVAS|EMBED|OBJECT|INPUT|SVG)$/;' +
                // The CSS above stops the part under the pointer from moving,
                // which covers the common case. This covers the rest: ANY
                // transformed ancestor — a card rotated by the design, a
                // parent mid-animation — makes a fixed child position against
                // that ancestor rather than the page, and the bar is a fixed
                // child several levels down. So rather than trust that fixed
                // means fixed, put the bar at its own origin, see where the
                // browser actually placed it, and correct by the difference.
                'function place(){' +
                    'if(!hot){bar.style.display="none";return;}' +
                    'var r=hot.getBoundingClientRect();' +
                    'bar.style.display="flex";' +
                    'bar.style.left="0px";bar.style.top="0px";' +
                    'var o=bar.getBoundingClientRect();' +
                    'bar.style.left=(Math.max(2,r.left)-o.left)+"px";' +
                    'bar.style.top=(Math.max(2,r.top-24)-o.top)+"px";}' +

                // Every box that holds parts can RECEIVE, and only the one the
                // pointer is in can START a drag.
                //
                // Both halves matter. A card could only ever be moved among
                // its own siblings, because one list was bound at a time and
                // that list was the only Sortable in the document — there was
                // nowhere else for a drop to land. Binding them all as equals
                // was tried and is worse: every instance sees the grip
                // pressed inside its own item, so pressing the grip on a
                // heading dragged the card around it instead.
                //
                // So they are not equals. All of them are created able to
                // accept, with `handle` set to something no element carries;
                // the list under the pointer has its handle switched on. One
                // list can begin a drag, all of them can end one.
                'var NO_HANDLE=".vela-not-a-handle";' +
                'var HANDLE=".vela-grip,[data-vela-drag-self]";' +
                // A box, never a heading: dropping a card "into" an <h2> is
                // not something anybody means, and the same tags that decide
                // what counts as a part decide what counts as a place.
                'function receivers(){var out=[];' +
                    'if(parts(root).length)out.push(root);' +
                    'Array.prototype.forEach.call(root.querySelectorAll("*"),function(el){' +
                        'if(BOX.test(el.tagName)&&parts(el).length&&!el.hasAttribute("data-vela-ui"))out.push(el);});' +
                    'return out;}' +
                'var from=null,fromPath=null,paths=null;' +

                // A part goes where things of its kind already are.
                //
                // Without this a card dropped ON another card goes INSIDE it —
                // the innermost box under the pointer is the one that accepts,
                // and a card is a box. Measured: dragging one card over
                // another put `div.fb-feature-card` inside
                // `div.fb-feature-card`, and every drag after that buried it
                // one level further. What it looks like is a card sinking into
                // the page.
                //
                // The test for "of its kind" is the one the editor already
                // uses to recognise a row of cards: the same tag, and a class
                // they share — with classless elements counting as a set of
                // their own, and a picture needing no more than being a
                // picture. A box holding nothing takes anything, or the row
                // you just emptied could never be filled again.
                'function classesOf(el){' +
                    'return (el.getAttribute("class")||"").split(/\\s+/).filter(function(c){return c;});}' +
                'function alike(a,b){' +
                    'if(!a||!b||a.tagName!==b.tagName)return false;' +
                    'if(REPLACED.test(a.tagName))return true;' +
                    'var ca=classesOf(a),cb=classesOf(b);' +
                    'if(!ca.length||!cb.length)return true;' +
                    'return ca.some(function(c){return cb.indexOf(c)>-1;});}' +
                'function takes(box,item){' +
                    'if(!box||!item||box===item||item.contains(box))return false;' +
                    'var held=parts(box).filter(function(p){return p!==item;});' +
                    'if(!held.length)return true;' +
                    'return held.some(function(p){return alike(p,item);});}' +

                'function makeReceiver(el){' +
                    'if(el.__velaSortable)return el.__velaSortable;' +
                    'el.__velaSortable=Sortable.create(el,{group:{name:"vela-parts",pull:true,' +
                        'put:function(to,fromList,dragged){return takes(to.el,dragged);}},' +
                        'handle:NO_HANDLE,animation:150,' +
                    // Positions are read off the DOM rather than taken from
                    // Sortable's own indices, which skip whatever `filter`
                    // excludes and would then not line up with the document.
                    // The bar is deliberately NOT filtered: Sortable tests the
                    // filter against the pressed element and everything above
                    // it, so excluding the bar excluded the grip inside it and
                    // refused every drag. It needs no excluding anyway — it is
                    // never a child of the list, only of a part.
                    // forceFallback because the drag begins on the toolbar's
                    // grip, which floats over the section. The browser's own
                    // drag-and-drop starts from the element pressed, and from
                    // an overlay it started nothing at all; Sortable's own
                    // pointer handling follows the grip to the part it belongs
                    // to. It also gives the same behaviour everywhere rather
                    // than each browser's native drag.
                        'forceFallback:true,fallbackTolerance:3,' +
                        'ghostClass:"vela-drag-ghost",filter:"style,script",' +
                        // Paths are read while the document is still as the
                        // editor has it. The one place a drop lands cannot be
                        // read afterwards is the destination's OWN path: move
                        // a card into a row that sits after it and that row
                        // has just shifted up one, so the path measured after
                        // the drop names something else. Measured before, and
                        // looked up by element.
                        'onStart:function(e){bar.style.display="none";' +
                            'from=Array.prototype.indexOf.call(e.from.children,e.item);' +
                            'fromPath=pathOf(e.from);' +
                            'paths=receivers().map(function(el){return [el,pathOf(el)];});},' +
                        // Which box is about to take it. Nothing else on the
                        // page says where a drop will land once it can land
                        // somewhere other than where it started.
                        'onMove:function(e){' +
                            'Array.prototype.forEach.call(root.querySelectorAll("[data-vela-drop]"),function(el){' +
                                'el.removeAttribute("data-vela-drop");});' +
                            'if(e.to&&e.to!==e.from)e.to.setAttribute("data-vela-drop","");' +
                            'return true;},' +
                        'onEnd:function(e){' +
                            'Array.prototype.forEach.call(root.querySelectorAll("[data-vela-drop]"),function(el){' +
                                'el.removeAttribute("data-vela-drop");});' +
                            'var to=Array.prototype.indexOf.call(e.to.children,e.item);' +
                            'if(from===null||to<0||(e.to===e.from&&to===from))return;' +
                            'var found=(paths||[]).filter(function(p){return p[0]===e.to;})[0];' +
                            'var toPath=found?found[1]:pathOf(e.to);' +
                            'if(fromPath===null||toPath===null)return;' +
                            'window.parent.postMessage({velaMove:{' +
                                'from:{container:fromPath,index:from},' +
                                'to:{container:toPath,index:to}}},"*");}});' +
                    'return el.__velaSortable;}' +

                // Every box is made able to receive once; the one the pointer
                // is in is the only one that can begin a drag.
                'function bind(next){' +
                    'if(next===list)return;' +
                    'if(list&&list.__velaSortable)list.__velaSortable.option("handle",NO_HANDLE);' +
                    'if(list)list.removeAttribute("data-vela-sortable");' +
                    'list=next;' +
                    'if(!list)return;' +
                    'list.setAttribute("data-vela-sortable","");' +
                    'makeReceiver(list).option("handle",HANDLE);}' +
                'receivers().forEach(makeReceiver);' +

                'function enclosing(){' +
                    'return (hot&&hot.parentElement)?partAt(hot.parentElement):null;}' +

                // What to call a part. Tags carry the answer for content; for
                // the boxes around it the class names of a copied site say
                // nothing a reader would recognise, so it is read off the
                // layout instead — a box sitting beside its neighbour is a
                // column, whatever the original called it.
                'var NAMES={H1:"Heading",H2:"Heading",H3:"Heading",H4:"Heading",H5:"Heading",' +
                    'H6:"Heading",P:"Text",IMG:"Image",A:"Link",BUTTON:"Button",UL:"List",OL:"List",' +
                    'LI:"List item",FORM:"Form",SECTION:"Section",FIGURE:"Figure",TABLE:"Table"};' +
                'function nameOf(el){' +
                    'if(!el)return "";' +
                    // What the person editing calls it. The editor names one a
                    // Card everywhere else; here it fell through to the
                    // geometry below and came out "Group", and in a menu
                    // offering to put a picture in one, the word matters.
                    'if(el.hasAttribute("data-vela-card"))return "Card";' +
                    // What the person editing calls it. The editor names a
                    // card a Card everywhere else; here it fell through to
                    // the geometry below and came out "Group", and in a menu
                    // that offers to put a picture in one, the word matters.
                    'if(el.hasAttribute&&el.hasAttribute("data-vela-card"))return "Card";' +
                    'if(NAMES[el.tagName])return NAMES[el.tagName];' +
                    'var up=el.parentElement,sibs=up?parts(up):[];' +
                    'if(sibs.length>1){' +
                        'var i=sibs.indexOf(el),other=sibs[i===0?1:i-1];' +
                        'var a=el.getBoundingClientRect(),b=other.getBoundingClientRect();' +
                        'if(Math.abs(a.top-b.top)<Math.max(8,Math.min(a.height,b.height)/2))return "Column";' +
                    '}' +
                    'return parts(el).length>1?"Group":"Block";}' +
                'function focusPart(el,pin){' +
                    'if(pin){' +
                        'if(pinned&&pinned!==el)pinned.removeAttribute("data-vela-pinned");' +
                        'pinned=el;' +
                        'if(pinned)pinned.setAttribute("data-vela-pinned","");' +
                        'window.parent.postMessage({velaSelect:el?pathOf(el):null},"*");' +
                    '}' +
                    'if(el===hot){place();return;}' +
                    // Pointing somewhere else answers the question by walking
                    // away from it.
                    'hideMenu();' +
                    'if(hot){hot.removeAttribute("data-vela-hot");' +
                        'hot.removeAttribute("data-vela-drag-self");}' +
                    'hot=el;' +
                    // The bar lives INSIDE the part it belongs to, because
                    // Sortable only accepts a handle that is a descendant of
                    // the item being dragged — parked on the body the grip was
                    // just a button on top of the page and pressing it started
                    // nothing. Appended last and positioned fixed, it neither
                    // shifts the layout nor moves any sibling's index.
                    'if(hot){hot.setAttribute("data-vela-hot","");' +
                        // See REPLACED above: inside a picture the bar renders
                        // nowhere, so it is parked and the picture is dragged
                        // by itself instead.
                        'if(REPLACED.test(hot.tagName)){' +
                            'hot.setAttribute("data-vela-drag-self","");' +
                            'document.body.appendChild(bar);}' +
                        'else hot.appendChild(bar);' +
                        'bind(hot.parentElement);}' +
                    'else {document.body.appendChild(bar);bind(null);}' +
                    'var up=enclosing();' +
                    'var upBtn=bar.querySelector(".vela-up");' +
                    'upBtn.style.display=(up&&up!==hot)?"":"none";' +
                    'if(up&&up!==hot)upBtn.title="Select the "+nameOf(up).toLowerCase()+" holding this";' +
                    'bar.querySelector(".vela-name").textContent=nameOf(hot);' +
                    // The same button, two jobs, and the tooltip is the only
                    // thing that says which one you are about to get.
                    'bar.querySelector(".vela-picture").title=hot.hasAttribute("data-vela-pick-image")' +
                        '?"Change this picture":"Put a picture in this";' +
                    'place();}' +

                // A drag leaves the grip almost immediately and travels over
                // other parts on its way. Following the pointer there would
                // rebind the list — destroying the very Sortable in the middle
                // of the drag, which quietly cancelled every move.
                'bar.addEventListener("mousedown",function(){dragging=true;});' +
                'document.addEventListener("mouseup",function(){dragging=false;},true);' +
                'document.addEventListener("mouseover",function(e){' +
                    'if(dragging||pinned)return;' +
                    // Pointing at the bar is still pointing at the part it
                    // belongs to, or it would vanish on the way to its buttons.
                    'if(e.target&&e.target.closest&&e.target.closest("[data-vela-ui]"))return;' +
                    'focusPart(partAt(e.target));' +
                '},true);' +
                // Only when the pointer leaves the preview altogether. Watching
                // mouseleave from the document catches every element the
                // pointer leaves on its way anywhere, so the bar was dropped
                // the instant anyone set off towards its buttons.
                'document.addEventListener("mouseout",function(e){' +
                    'if(!e.relatedTarget&&!pinned)focusPart(null);' +
                '},true);' +

                // Clicking holds whatever is under the pointer. Wording keeps
                // its caret as well — being able to move a heading and rewrite
                // it are not different jobs to be in different states for.
                'document.addEventListener("click",function(e){' +
                    'if(dragging)return;' +
                    'if(e.target&&e.target.closest&&e.target.closest("[data-vela-ui]"))return;' +
                    // A picture lying under the click is what the click was
                    // for; holding the box it happens to sit in instead left
                    // the panel saying "nothing in this part is wording, a
                    // picture or a link" over the very picture being changed.
                    'var behind=pictureBehind(e);' +
                    'focusPart(behind||partAt(e.target),true);' +
                '},false);' +
                // Escape steps out to whatever holds the current part, and only
                // lets go once there is nothing further out. Selecting the
                // heading inside a column when the column was meant is the
                // ordinary mistake, and stepping out is the fix for it — where
                // letting go entirely just means starting the aim again.
                'document.addEventListener("keydown",function(e){' +
                    'if(e.key!=="Escape"||!pinned)return;' +
                    'e.preventDefault();' +
                    'if(document.activeElement&&document.activeElement.isContentEditable)' +
                        'document.activeElement.blur();' +
                    'var up=enclosing();' +
                    'if(up&&up!==pinned)focusPart(up,true);else focusPart(null,true);' +
                '},true);' +

                // Backspace and Delete take the part out — the same thing the
                // bar\'s × does, reached the way anybody would try first.
                //
                // On what the bar is ON, so the answer is whatever is outlined
                // in front of you: a part held by a click if there is one,
                // otherwise the part under the pointer.
                //
                // Never while wording is being typed. In a contenteditable
                // both keys mean a letter, and a heading being shortened
                // one character at a time would otherwise vanish on the first
                // press. Backspace also walks the browser back a page when
                // nothing takes it, which loses the whole editor.
                'document.addEventListener("keydown",function(e){' +
                    'if(e.key!=="Backspace"&&e.key!=="Delete")return;' +
                    'var a=document.activeElement;' +
                    'if(a&&(a.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)))return;' +
                    'var going=pinned||hot;' +
                    'if(!going)return;' +
                    'var path=pathOf(going);if(path===null)return;' +
                    'e.preventDefault();' +
                    'window.parent.postMessage({velaPick:path},"*");' +
                '},true);' +

                'window.addEventListener("scroll",place,true);' +
                'window.addEventListener("resize",place);' +

                'bar.querySelector(".vela-up").addEventListener("click",function(e){' +
                    'e.preventDefault();e.stopPropagation();' +
                    'var up=enclosing();' +
                    // Held, not merely shown: stepping out is a choice, and
                    // letting the next pointer movement undo it would make the
                    // button useless for reaching anything.
                    'if(up&&up!==hot)focusPart(up,true);' +
                '});' +
                'bar.querySelector(".vela-copy").addEventListener("click",function(e){' +
                    'e.preventDefault();e.stopPropagation();' +
                    'if(!hot)return;' +
                    'var path=pathOf(hot);if(path===null)return;' +
                    'window.parent.postMessage({velaDuplicate:path},"*");' +
                '});' +
                // Where a picture goes is three different answers, and it used
                // to be one: always the last thing inside, which then had to
                // be dragged. And "behind it" was not an answer at all here —
                // it lived in the Style tab, two steps away from the button
                // somebody had already found, so it may as well not have.
                'var menu=document.createElement("div");' +
                'menu.setAttribute("data-vela-ui","");' +
                'menu.className="vela-menu";' +
                'menu.setAttribute("contenteditable","false");' +
                'menu.style.display="none";' +
                'document.body.appendChild(menu);' +
                'function hideMenu(){menu.style.display="none";}' +
                'function askWhere(){' +
                    'if(!hot)return;' +
                    'var path=pathOf(hot);if(path===null)return;' +
                    // A box that already holds things takes the picture among
                    // them; anything else takes it alongside.
                    // Past the link wrapper, because that is where the picture
                    // will really go — and because the menu offered to put one
                    // "at the top of the link", which is not a thing anybody
                    // means.
                    // parts(), never children: the bar is appended INSIDE the
                    // part it belongs to, so counting raw children counts the
                    // editor's own furniture. It made a wrapper look like it
                    // held two things, so the menu offered to put a picture
                    // "at the top of the link" — which is not a thing anybody
                    // means, and not where it would have gone either.
                    'var into=(hot.hasAttribute("data-vela-link-wrap")&&parts(hot).length===1)' +
                        '?parts(hot)[0]:hot;' +
                    'var holds=parts(into).length>0&&!REPLACED.test(into.tagName);' +
                    'var name=nameOf(into).toLowerCase();' +
                    'var choices=holds' +
                        '?[["top","At the top of the "+name],["bottom","At the bottom of the "+name]]' +
                        ':[["before","Above this"],["after","Below this"]];' +
                    'choices.push(["background","Behind the "+name+", as its background"]);' +
                    'menu.innerHTML="";' +
                    'choices.forEach(function(c){' +
                        'var b=document.createElement("button");' +
                        'b.type="button";b.textContent=c[1];' +
                        'b.addEventListener("click",function(ev){' +
                            'ev.preventDefault();ev.stopPropagation();' +
                            'hideMenu();' +
                            'window.parent.postMessage({velaPicture:path,how:c[0]},"*");' +
                        '});' +
                        'menu.appendChild(b);});' +
                    'var r=bar.getBoundingClientRect();' +
                    'menu.style.display="flex";' +
                    'menu.style.left="0px";menu.style.top="0px";' +
                    'var o=menu.getBoundingClientRect();' +
                    'menu.style.left=(Math.max(2,r.left)-o.left)+"px";' +
                    'menu.style.top=(r.bottom+4-o.top)+"px";' +
                '}' +
                // On a picture the button means the one thing it can mean:
                // change this picture. Asking a photograph whereabouts in
                // itself a picture should go is not a question.
                'bar.querySelector(".vela-picture").addEventListener("click",function(e){' +
                    'e.preventDefault();e.stopPropagation();' +
                    'if(menu.style.display!=="none"){hideMenu();return;}' +
                    'var img=hot&&hot.hasAttribute("data-vela-pick-image")?hot:null;' +
                    'if(img){window.parent.postMessage({velaImage:{' +
                        'field:img.getAttribute("data-vela-field")}},"*");return;}' +
                    'askWhere();' +
                '});' +
                // Anywhere else puts it away — but not a press on the menu
                // itself, whose buttons have not run yet, nor on the button
                // that opened it, which is a toggle.
                'document.addEventListener("click",function(e){' +
                    'if(menu.contains(e.target))return;' +
                    'if(e.target&&e.target.closest&&e.target.closest(".vela-picture"))return;' +
                    'hideMenu();' +
                '},true);' +
                'bar.querySelector(".vela-drop").addEventListener("click",function(e){' +
                    'e.preventDefault();e.stopPropagation();' +
                    'if(!hot)return;' +
                    'var path=pathOf(hot);if(path===null)return;' +
                    'window.parent.postMessage({velaPick:path},"*");' +
                '});' +

                // The choice survives the redraw a drop causes: the editor
                // hands back the position it should land on.
                //
                // LAST, and it has to stay last. This ran where it reads —
                // straight after the listeners — and focusPart calls hideMenu,
                // whose menu is created further down: `var menu` is hoisted but
                // still undefined up there, so restoring the choice threw
                // "Cannot read properties of undefined", the rest of this
                // script never ran, and every later focusPart threw the same.
                // The bar stopped appearing on anything at all. What that looks
                // like from outside is a drag that works once: the drop redraws
                // the preview WITH a choice to restore, and from then on
                // nothing in the section can be pointed at or moved — reported
                // as "there is nothing left to drag".
                'if(picked!==null){var re=nodeAt(picked);if(re)focusPart(re,pickedHold);}' +
            '})();<\/script>';

        // Once the pointer has been in the preview, the focus belongs to the
        // frame, and Ctrl+Z never reaches the editor around it — the shortcut
        // simply did nothing after a drag or after leaving a part out. The
        // frame passes it back out instead.
        //
        // Not while the caret is in wording being typed: there the browser's
        // own undo works letter by letter, and what it puts back arrives here
        // through the same input event any edit does.
        var keyJs = '<script>(function(){' +
            'document.addEventListener("keydown",function(e){' +
                'if(!(e.ctrlKey||e.metaKey))return;' +
                'var k=(e.key||"").toLowerCase();' +
                // Ctrl+S is worth passing out even mid-sentence: the browser's
                // own "save this file" dialog is never what was meant, and the
                // wording being typed is exactly what wants keeping.
                'if(k==="s"){e.preventDefault();window.parent.postMessage({velaSave:true},"*");return;}' +
                'if(k!=="z"&&k!=="y")return;' +
                'if(e.target&&e.target.isContentEditable)return;' +
                'e.preventDefault();' +
                'window.parent.postMessage({velaUndo:{redo:k==="y"||e.shiftKey}},"*");' +
            '},true);' +
        '})();<\/script>';

        // Redrawing the whole document would otherwise send the preview back to
        // the top on every keystroke, and on every drop — exactly when the part
        // being worked on is halfway down the section.
        var frame = $frame[0];
        var scroll = 0;
        try { scroll = (frame.contentWindow && frame.contentWindow.scrollY) || 0; } catch (e) {}
        frame.onload = function() {
            if (!scroll) return;
            try { frame.contentWindow.scrollTo(0, scroll); } catch (e) {}
        };

        // Styles go in the head; the script goes after the markup. It looks the
        // section up as it runs, and in the head it ran against a body that did
        // not exist yet — bailing on a null wrapper and binding nothing at all,
        // silently.
        frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8">' +
            '<style>body{margin:0}' + pageCustomCss() + '</style>' +
            previewCss + '</head><body>' + html + previewJs + keyJs + '</body></html>';

        // Spent on the redraw it was set for. Every other one holds the choice,
        // which is what the panel out here needs.
        _htmlSelectedHold = true;
    }

    function scheduleImportedPreview() {
        clearTimeout(_htmlPreviewTimer);
        _htmlPreviewTimer = setTimeout(refreshImportedPreview, 350);
    }

    // --- Design controls for an imported section ---------------------------
    //
    // The wording could be edited but nothing about how it looked, which is
    // the next thing anyone reaches for: bigger heading, our colours, four
    // logos per row instead of six. The source stylesheet stays untouched;
    // the choices are stored as JSON on the wrapper and re-emitted as one
    // <style> block inside the section, so they always win over the imported
    // rules and can be changed or cleared again later.

    var DESIGN_FONTS = [
        ['', 'Keep the original'],
        ['inherit', "This site's font"],
        ['system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', 'System sans'],
        ['Georgia, "Times New Roman", serif', 'Serif'],
        ['"Courier New", ui-monospace, monospace', 'Monospace']
    ];

    /** Only values we generated ourselves are allowed back out into CSS. */
    function safeCssValue(value, pattern) {
        value = (value === null || value === undefined) ? '' : String(value).trim();
        if (value === '') return '';
        return pattern.test(value) ? value : '';
    }

    function readDesign(wrapper) {
        if (!wrapper) return {};
        try { return JSON.parse(wrapper.getAttribute('data-vela-design') || '{}') || {}; }
        catch (e) { return {}; }
    }

    var DESIGN_COLOUR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%]+\)|transparent|[a-z]{3,20})$/i;
    var DESIGN_LENGTH = /^-?\d{1,4}(px|rem|em|%|vw|vh)?$/i;

    /**
     * A picture address, and nothing that could end the url() around it.
     *
     * Quotes, brackets and whitespace are excluded rather than escaped: this
     * value is written straight into a stylesheet, and the only safe rule for
     * that is one that cannot close the declaration it sits in. Anything else
     * is refused rather than repaired, the same as every other value here.
     */
    var DESIGN_IMAGE = /^(https?:\/\/|\/|data:image\/)[^"'()\s;{}]{1,1000}$/i;

    /**
     * "#1a2b3c" as "26,43,60", for putting a colour inside rgba().
     *
     * Only ever called with a value that has already been through the hex
     * pattern above, so there is nothing to fall back to.
     */
    function channelsOf(hex) {
        var h = String(hex).replace('#', '');

        return [
            parseInt(h.slice(0, 2), 16),
            parseInt(h.slice(2, 4), 16),
            parseInt(h.slice(4, 6), 16),
        ].join(',');
    }

    /**
     * Drop anything that is not one of the values these controls produce.
     *
     * Run before the choices are stored, not only before they are written into
     * CSS: a rejected value kept in the saved attribute is a string from a
     * form sitting in the page's markup, and there is no reason to carry it.
     */
    function sanitizeDesign(design) {
        design = design || {};
        var clean = {};

        [['textColor', DESIGN_COLOUR], ['background', DESIGN_COLOUR], ['headingSize', DESIGN_LENGTH],
         ['bodySize', DESIGN_LENGTH], ['padding', DESIGN_LENGTH], ['maxWidth', DESIGN_LENGTH]].forEach(function(pair) {
            var value = safeCssValue(design[pair[0]], pair[1]);
            if (value) clean[pair[0]] = value;
        });

        var font = (design.font || '').replace(/[<>{};]/g, '').trim();
        if (font && DESIGN_FONTS.some(function(f) { return f[0] === font; })) clean.font = font;

        if (['left', 'center', 'right'].indexOf(design.align) > -1) clean.align = design.align;

        var grids = {};
        Object.keys(design.grids || {}).forEach(function(id) {
            var columns = parseInt(design.grids[id], 10);
            if (/^g\d+$/.test(id) && columns >= 1 && columns <= 8) grids[id] = columns;
        });
        if (Object.keys(grids).length) clean.grids = grids;

        // How each row is arranged. Kept to the handful of shapes the
        // controls offer, since these end up inside a CSS selector and a
        // declaration.
        var layout = {};
        Object.keys(design.layout || {}).forEach(function(id) {
            if (!/^g\d+$/.test(id)) return;
            var wanted = design.layout[id] || {};
            var kept = {};
            if (LAYOUT_SPLITS.indexOf(wanted.split) > -1) kept.split = wanted.split;
            if (LAYOUT_GAPS.indexOf(wanted.gap) > -1) kept.gap = wanted.gap;
            if (['start', 'center', 'end', 'stretch'].indexOf(wanted.align) > -1) kept.align = wanted.align;
            if (wanted.reverse === true || wanted.reverse === 'true') kept.reverse = true;
            if (Object.keys(kept).length) layout[id] = kept;
        });
        if (Object.keys(layout).length) clean.layout = layout;

        // Parts the user chose not to show. Ids only — anything else here
        // would end up inside a CSS selector.
        var hidden = (design.hidden || []).filter(function(id) {
            return /^[fp]\d+$/.test(id);
        });
        if (hidden.length) clean.hidden = hidden.slice(0, 200);

        // One paragraph in a different colour, one heading a size smaller: the
        // section-wide controls cannot say that, because they say it about
        // everything at once.
        var parts = {};
        Object.keys(design.parts || {}).slice(0, 300).forEach(function(id) {
            if (!/^[fp]\d+$/.test(id)) return;
            var from = design.parts[id] || {}, kept = {};

            [['color', DESIGN_COLOUR], ['background', DESIGN_COLOUR], ['size', DESIGN_LENGTH],
             ['lineHeight', /^\d{1,2}(\.\d{1,2})?$/], ['spaceBelow', DESIGN_LENGTH],
             ['padding', DESIGN_LENGTH], ['radius', DESIGN_LENGTH],
             ['bgImage', DESIGN_IMAGE], ['bgFit', /^(cover|contain)$/], ['darken', /^\d{1,2}%$/],
             ['place', /^(top|middle|bottom|spread)$/], ['height', DESIGN_HEIGHT],
             ['overlay', /^#[0-9a-f]{6}$/i]].forEach(function(pair) {
                var value = safeCssValue(from[pair[0]], pair[1]);
                if (value) kept[pair[0]] = value;
            });
            if (PART_WEIGHTS.indexOf(from.weight) > 0) kept.weight = from.weight;
            if (from.style === 'italic' || from.style === 'normal') kept.style = from.style;
            if (['left', 'center', 'right'].indexOf(from.align) > -1) kept.align = from.align;

            if (Object.keys(kept).length) parts[id] = kept;
        });
        if (Object.keys(parts).length) clean.parts = parts;

        return clean;
    }

    var PART_WEIGHTS = ['', '300', '400', '500', '600', '700', '800'];
    var PART_SIZES = ['12px', '14px', '16px', '18px', '20px', '24px', '28px', '32px', '40px', '48px', '64px'];
    /* Words on a photograph are unreadable more often than not, so the amount
       of black over it is offered beside the picture rather than left to be
       discovered. Stops at 70%: past that it is a dark box, and the colour
       field says that in one step. */
    var PART_DARKEN = ['10%', '20%', '30%', '40%', '50%', '60%', '70%'];

    /** What an overlay is worth when a colour has been chosen and nothing else. */
    var OVERLAY_DEFAULT = '40%';

    /**
     * Where a part's content sits in a box taller than it needs.
     *
     * A card written to a fixed height packs its content somewhere on purpose
     * — `justify-content:flex-end` is in the stylesheet of the very card this
     * was asked about, so its heading sat at the bottom and looked deliberate
     * until a picture was added and everything slid down together. Nothing in
     * this panel could say otherwise: the alignment control here is
     * text-align, which is a different question.
     *
     * The words are the plain ones; the CSS is beside them.
     */
    var PART_PLACES = { top: 'flex-start', middle: 'center', bottom: 'flex-end', spread: 'space-between' };

    /**
     * How tall a part is, offered as a floor rather than a fixed size.
     *
     * `min-height` and not `height`, because a card whose height is fixed and
     * whose content does not fit is a card with its words cut off — and these
     * cards carry `overflow:hidden` from the design, so the cutting would be
     * silent. A floor is what a card wants anyway: the design's own is
     * `min-height:320px`, which is why they line up when they are nearly
     * empty. "auto" gives that up and lets the content decide.
     */
    var PART_HEIGHTS = ['auto', '160px', '240px', '320px', '400px', '520px', '640px'];
    var DESIGN_HEIGHT = /^(auto|\d{1,4}(px|rem|em|vh|%)?)$/i;

    var PART_SPACES = ['0px', '4px', '8px', '12px', '16px', '24px', '32px', '48px'];
    var PART_LINES = ['1', '1.1', '1.25', '1.4', '1.6', '1.8', '2'];
    var PART_RADII = ['0px', '4px', '8px', '12px', '16px', '24px', '999px'];

    function designCss(blockId, design, grids) {
        var sel = '[data-vela-block="' + blockId + '"]';
        var css = '';

        var text = design.textColor || '';
        var background = design.background || '';
        var heading = design.headingSize || '';
        var body = design.bodySize || '';
        var padding = design.padding || '';
        var maxWidth = design.maxWidth || '';
        var font = design.font || '';
        var align = design.align || '';

        // Utility frameworks set colours and sizes on the element itself, so
        // these have to outrank a class rule of equal specificity.
        // The wrapper alone is not enough: the section inside paints its own
        // background over it, so the colour appeared to do nothing. Cards and
        // panels are divs and keep theirs.
        if (background) {
            css += sel + ',' + sel + ' :where(section,header,footer,main,article){background:' + background + ' !important}';
        }
        if (text) css += sel + ',' + sel + ' :where(p,span,li,a,h1,h2,h3,h4,h5,h6,div){color:' + text + ' !important}';
        if (font) css += sel + ',' + sel + ' *{font-family:' + font + ' !important}';
        if (heading) css += sel + ' :where(h1,h2,h3){font-size:' + heading + ' !important;line-height:1.15}';
        if (body) css += sel + ' :where(p,li,span):not(:has(*)){font-size:' + body + ' !important}';
        if (padding) css += sel + '{padding-top:' + padding + ' !important;padding-bottom:' + padding + ' !important}';
        if (maxWidth) css += sel + '{max-width:' + maxWidth + ';margin-left:auto;margin-right:auto}';
        if (align) css += sel + ',' + sel + ' :where(p,h1,h2,h3,h4){text-align:' + align + ' !important}';

        (design.hidden || []).forEach(function(id) {
            var attribute = id.charAt(0) === 'f' ? 'data-vela-field' : 'data-vela-part';
            css += sel + ' [' + attribute + '="' + id + '"]{display:none !important}';
        });

        // After the section-wide rules on purpose, though it hardly matters:
        // an id selector outranks the `:where()` those are written with, which
        // is what lets one paragraph disagree with the section around it.
        Object.keys(design.parts || {}).forEach(function(id) {
            var p = design.parts[id] || {};
            var attribute = id.charAt(0) === 'f' ? 'data-vela-field' : 'data-vela-part';
            var rules = '';

            var boxRules = '';
            // A box's own rules: painted on the element and nowhere else. Put
            // through the text rule below they would reach every span inside
            // it, and a background would be drawn behind each word instead of
            // behind the box.
            if (p.background) boxRules += 'background:' + p.background + ' !important;';

            // A picture behind the part, over whatever colour it also has —
            // which is what shows while the picture loads, and if it never
            // does. The darkening is a flat gradient in the same property
            // rather than an overlay element: words on a photograph are
            // unreadable more often than not, and an element would have to be
            // put inside the very markup this panel exists to avoid touching.
            if (p.bgImage) {
                var layers = [];
                // Choosing a colour IS choosing an overlay. Without this the
                // colour was accepted, stored, and drawn nowhere, because the
                // strength beside it still said none — so the control did
                // nothing at all until a second one was also set, with nothing
                // on screen to say so.
                var darken = parseInt(p.darken || (p.overlay ? OVERLAY_DEFAULT : '0'), 10) / 100;

                if (darken > 0) {
                    var tint = channelsOf(p.overlay || '#000000') + ',' + darken;
                    layers.push('linear-gradient(rgba(' + tint + '),rgba(' + tint + '))');
                }
                layers.push('url("' + p.bgImage + '")');

                boxRules += 'background-image:' + layers.join(',') + ' !important;'
                    + 'background-size:' + (p.bgFit || 'cover') + ' !important;'
                    + 'background-position:center !important;background-repeat:no-repeat !important;';
            }

            if (p.padding) boxRules += 'padding:' + p.padding + ' !important;';
            if (p.radius) boxRules += 'border-radius:' + p.radius + ' !important;';
            // See PART_HEIGHTS: a floor, never a ceiling.
            if (p.height) boxRules += 'min-height:' + p.height + ' !important;';

            // Both properties, because the same question is called different
            // things depending on how the box lays its children out: a column
            // of flex items answers to justify-content, a grid and a wrapped
            // row to align-content. Whichever does not apply is ignored.
            if (PART_PLACES[p.place]) {
                boxRules += 'justify-content:' + PART_PLACES[p.place] + ' !important;'
                    + 'align-content:' + PART_PLACES[p.place] + ' !important;';
            }
            if (boxRules) {
                css += sel + ' [' + attribute + '="' + id + '"]{' + boxRules + '}';
            }

            if (p.color) rules += 'color:' + p.color + ' !important;';
            if (p.size) rules += 'font-size:' + p.size + ' !important;';
            if (p.weight) rules += 'font-weight:' + p.weight + ' !important;';
            if (p.style) rules += 'font-style:' + p.style + ' !important;';
            if (p.align) rules += 'text-align:' + p.align + ' !important;';
            if (p.lineHeight) rules += 'line-height:' + p.lineHeight + ' !important;';
            if (p.spaceBelow) rules += 'margin-bottom:' + p.spaceBelow + ' !important;';
            if (!rules) return;

            // The wording of a heading often sits in a span inside it, and a
            // colour set on the heading alone loses to whatever the copied
            // stylesheet says about that span.
            css += sel + ' [' + attribute + '="' + id + '"],' +
                sel + ' [' + attribute + '="' + id + '"] :where(span,strong,em,b,i,a){' + rules + '}';
        });

        (grids || []).forEach(function(g) {
            var row = sel + ' [data-vela-grid="' + g.id + '"]';
            var columns = parseInt((design.grids || {})[g.id], 10);
            var layout = (design.layout || {})[g.id] || {};
            var declarations = '';

            // A split describes two columns; asking for a number of columns
            // describes any row. Either turns the row into a grid, so the
            // widths below can only ever apply to something laid out as one.
            if (layout.split) {
                var parts = layout.split.split('/');
                declarations += 'display:grid !important;grid-template-columns:' +
                    parseInt(parts[0], 10) + 'fr ' + parseInt(parts[1], 10) + 'fr !important;';
            } else if (columns >= 1 && columns <= 8) {
                declarations += 'display:grid !important;grid-template-columns:repeat(' +
                    columns + ',minmax(0,1fr)) !important;';
            }

            if (layout.gap) declarations += 'gap:' + layout.gap + ' !important;';
            if (layout.align) declarations += 'align-items:' + layout.align + ' !important;';

            if (declarations) css += row + '{' + declarations + '}';

            // Reversed by writing direction rather than by `order`, which only
            // grid and flex obey — this turns a row round whatever it is laid
            // out with, and the children are set back so their own text does
            // not read right to left.
            if (layout.reverse) {
                css += row + '{direction:rtl !important}' + row + ' > *{direction:ltr !important}';
            }
        });

        return css;
    }

    function applyDesign(doc, design) {
        var wrapper = doc.querySelector('[data-vela-block]');
        if (!wrapper) return doc;

        design = sanitizeDesign(design);
        var blockId = wrapper.getAttribute('data-vela-block');

        // A form control that is merely invisible is still submitted, and an
        // empty "Country" would arrive with every enquiry. Hidden controls are
        // switched off in the markup as well; shown ones get switched back on.
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-hidden-control]'), function(el) {
            el.removeAttribute('disabled');
            el.removeAttribute('data-vela-hidden-control');
        });
        (design.hidden || []).forEach(function(id) {
            var attribute = id.charAt(0) === 'f' ? 'data-vela-field' : 'data-vela-part';
            var host = doc.querySelector('[' + attribute + '="' + id + '"]');
            if (!host) return;
            var controls = host.matches('input,select,textarea') ? [host] : host.querySelectorAll('input,select,textarea');
            Array.prototype.forEach.call(controls, function(control) {
                control.setAttribute('disabled', 'disabled');
                control.setAttribute('data-vela-hidden-control', '1');
            });
        });
        var grids = gridElements(doc);
        var css = designCss(blockId, design, grids);

        var hasChoice = Object.keys(design || {}).some(function(k) {
            return k === 'grids' ? Object.keys(design.grids || {}).length : design[k];
        });
        if (hasChoice) {
            wrapper.setAttribute('data-vela-design', JSON.stringify(design));
        } else {
            wrapper.removeAttribute('data-vela-design');
        }

        var style = wrapper.querySelector('style[data-vela-design-style]');
        if (!css) {
            if (style) style.parentNode.removeChild(style);
            return doc;
        }
        if (!style) {
            style = doc.createElement('style');
            style.setAttribute('data-vela-design-style', '');
            wrapper.insertBefore(style, wrapper.firstChild);
        }
        style.textContent = css;

        return doc;
    }

    function gridElements(doc) {
        return Array.prototype.slice.call(doc.querySelectorAll('[data-vela-grid]')).map(function(el) {
            return {
                id: el.getAttribute('data-vela-grid'),
                count: parseInt(el.getAttribute('data-vela-grid-count'), 10) || 0,
                label: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24)
            };
        });
    }

    /** Sizes offered as a list; "Custom…" reveals a box for anything else. */
    // Two columns is the row people rearrange; past that a split stops being
    // meaningful and the column count does the work.
    var LAYOUT_SPLITS = ['50/50', '60/40', '40/60', '70/30', '30/70', '33/67', '67/33'];
    var LAYOUT_GAPS = ['0px', '8px', '16px', '24px', '32px', '48px', '64px'];

    var DESIGN_PRESETS = {
        headingSize: { label: 'Heading size', values: ['28px', '32px', '40px', '48px', '56px', '64px', '72px'] },
        bodySize:    { label: 'Body text size', values: ['14px', '15px', '16px', '18px', '20px', '22px'] },
        padding:     { label: 'Space above &amp; below', values: ['0px', '24px', '40px', '64px', '80px', '120px', '160px'] },
        maxWidth:    { label: 'Content width', values: ['720px', '960px', '1140px', '1280px', '1440px', '100%'] }
    };

    function designLabel(text, extra) {
        return '<label class="mb-1 ' + (extra || '') + '" style="font-size:.75rem;color:#6c757d;">' + text + '</label>';
    }

    /**
     * A colour as a swatch and a text box together.
     *
     * Typing a hex code is fine for someone who has one; everyone else wants
     * to pick. Both write the same value, and the × puts it back to whatever
     * the section came with.
     */
    function designColourField(name, label, value, width) {
        var hex = /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#ffffff';

        return '<div class="form-group ' + (width || 'col-md-6') + ' mb-2">' + designLabel(label) +
            '<div class="input-group input-group-sm vela-colour-group">' +
                '<div class="input-group-prepend"><span class="input-group-text p-0" style="overflow:hidden">' +
                    '<input type="color" class="vela-design-swatch" data-swatch-for="' + name + '" value="' + escHtml(hex) + '" ' +
                        'style="width:34px;height:29px;border:0;padding:0;background:none;cursor:pointer" ' +
                        'title="Pick a colour">' +
                '</span></div>' +
                '<input type="text" class="form-control vela-design" data-design="' + name + '" ' +
                    'value="' + escHtml(value || '') + '" placeholder="Keep the original">' +
                '<div class="input-group-append">' +
                    '<button class="btn btn-outline-secondary vela-design-clear" type="button" data-clear-for="' + name + '" ' +
                        'title="Keep the original">&times;</button>' +
                '</div>' +
            '</div></div>';
    }

    function designSizeField(name, value, width) {
        var preset = DESIGN_PRESETS[name];
        var known = preset.values.indexOf(value) > -1;
        var custom = !!value && !known;

        var options = ['<option value="">Keep the original</option>'];
        preset.values.forEach(function(v) {
            options.push('<option value="' + v + '"' + (value === v ? ' selected' : '') + '>' + v + '</option>');
        });
        options.push('<option value="__custom"' + (custom ? ' selected' : '') + '>Custom…</option>');

        return '<div class="form-group ' + (width || 'col-md-4') + ' mb-2">' + designLabel(preset.label) +
            '<select class="form-control form-control-sm vela-design" data-design="' + name + '">' + options.join('') + '</select>' +
            '<input type="text" class="form-control form-control-sm mt-1 vela-design-custom" data-design-custom="' + name + '" ' +
                'value="' + escHtml(custom ? value : '') + '" placeholder="e.g. 3rem"' + (custom ? '' : ' hidden') + '>' +
            '</div>';
    }

    /**
     * The id the selected part is styled by, creating one if it has none.
     *
     * Only when something is actually being set: an id handed out on every
     * click would put an attribute into the markup for each part merely looked
     * at, and each of those would land in the undo history as a change.
     */
    /**
     * Set one styling value on the selected part, or clear it with ''.
     *
     * The select and text controls write themselves back through their own
     * change handler, which reads every control in the panel at once. A
     * picture is chosen somewhere else entirely — in the media dialog — so it
     * has nothing to read, and says what it changed instead.
     */
    function setPartStyle(name, value) {
        var id = selectedPartId(_htmlDoc, true);
        if (!id) return;

        var values = _htmlPartStyles[id] || {};

        if (value) values[name] = value;
        else delete values[name];

        if (Object.keys(values).length) _htmlPartStyles[id] = values;
        else delete _htmlPartStyles[id];

        // Redrawn rather than only refreshed: choosing a picture brings the
        // controls that belong with one — how it fits, how dark — and taking
        // it away takes them with it.
        redrawPartPanel();
        refreshImportedPreview();
    }

    /**
     * The thing a link wrapper stands for.
     *
     * A part given a link is wrapped in an `<a style="display:contents">`, and
     * the wrapper is what a path resolves to, because it is the child of the
     * row. Everything this panel says — a background, padding, corners, hiding
     * — would then be said about an element that has no box, and
     * display:contents paints nothing at all on the live page. Measured in the
     * editor: a background picture chosen for a card landed on the wrapper and
     * the card stayed as it was.
     */
    function throughLinkWrap(el) {
        return (el && el.hasAttribute && el.hasAttribute('data-vela-link-wrap') && el.children.length === 1)
            ? el.firstElementChild
            : el;
    }

    function selectedPartId(doc, assign) {
        if (_htmlSelected === null) return null;

        var el = throughLinkWrap(nodeAtPath(doc, _htmlSelected));
        if (!el || !el.parentElement || el.hasAttribute('data-vela-block')) return null;

        var id = el.getAttribute('data-vela-field') || el.getAttribute('data-vela-part');
        if (id || !assign) return id;

        var next = 1;
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-part]'), function(n) {
            var v = parseInt((n.getAttribute('data-vela-part') || '').slice(1), 10);
            if (v >= next) next = v + 1;
        });
        id = 'p' + next;
        el.setAttribute('data-vela-part', id);
        return id;
    }

    /** The swatch belonging to one part field. */
    function partSwatchSelector(name) {
        return name === 'color'
            ? '.vela-part-swatch:not([data-for])'
            : '.vela-part-swatch[data-for="' + name + '"]';
    }

    function partSelect(name, label, values, current, blank) {
        var options = ['<option value="">' + (blank || 'Keep the original') + '</option>'];
        values.forEach(function(v) {
            if (v === '') return;
            options.push('<option value="' + escHtml(v) + '"' +
                (String(current) === String(v) ? ' selected' : '') + '>' + escHtml(v) + '</option>');
        });
        return '<div class="form-group col-md-6 mb-2">' + designLabel(label) +
            '<select class="form-control form-control-sm vela-part-design" data-part-design="' + name + '">' +
            options.join('') + '</select></div>';
    }

    /**
     * The controls for whatever is selected in the preview.
     *
     * The design controls could only ever say something about the whole
     * section — every heading the same size, every paragraph the same colour —
     * so the one thing anyone wants next, a single paragraph made smaller or a
     * figure in the brand colour, had no way to be said at all.
     */
    function renderPartDesign(doc) {
        var id = selectedPartId(doc, false);
        var el = _htmlSelected === null ? null : nodeAtPath(doc, _htmlSelected);

        if (!el || el.hasAttribute('data-vela-block')) {
            return '<div class="alert alert-light border py-2 mb-3" style="font-size:.8rem;">' +
                'Click any part of the preview to style just that part — its size, colour, weight and spacing. ' +
                'The controls below apply to the whole section.' +
                '</div>';
        }

        var p = (id && _htmlPartStyles[id]) || {};
        var label = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 32)
            || '<' + el.tagName.toLowerCase() + '>';
        var colour = /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color : '#111111';
        var background = /^#[0-9a-f]{6}$/i.test(p.background || '') ? p.background : '#ffffff';
        var set = Object.keys(p).length;

        return '<details class="mb-3" open id="vela-part-design" data-part-id="' + escHtml(id || '') + '">' +
            '<summary style="cursor:pointer;font-weight:500;">' +
                '<i class="fas fa-highlighter mr-1"></i> This part' +
                '<span class="text-muted ml-1" style="font-weight:400;font-size:.8rem;">— ' + escHtml(label) + '</span>' +
            '</summary>' +
            '<div class="form-row mt-2">' +
                '<div class="form-group col-md-6 mb-2">' + designLabel('Colour') +
                    '<div class="input-group input-group-sm">' +
                        '<div class="input-group-prepend"><span class="input-group-text p-0" style="overflow:hidden">' +
                            '<input type="color" class="vela-part-swatch" value="' + escHtml(colour) + '" ' +
                                'style="width:34px;height:29px;border:0;padding:0;background:none;cursor:pointer">' +
                        '</span></div>' +
                        '<input type="text" class="form-control vela-part-design" data-part-design="color" ' +
                            'value="' + escHtml(p.color || '') + '" placeholder="Keep the original">' +
                        '<div class="input-group-append">' +
                            '<button class="btn btn-outline-secondary vela-part-clear" type="button" ' +
                                'title="Keep the original">&times;</button>' +
                        '</div>' +
                    '</div></div>' +
                '<div class="form-group col-md-6 mb-2">' + designLabel('Background') +
                    '<div class="input-group input-group-sm vela-colour-group">' +
                        '<div class="input-group-prepend"><span class="input-group-text p-0" style="overflow:hidden">' +
                            '<input type="color" class="vela-part-swatch" data-for="background" value="' + escHtml(background) + '" ' +
                                'style="width:34px;height:29px;border:0;padding:0;background:none;cursor:pointer">' +
                        '</span></div>' +
                        '<input type="text" class="form-control vela-part-design" data-part-design="background" ' +
                            'value="' + escHtml(p.background || '') + '" placeholder="Keep the original">' +
                        '<div class="input-group-append">' +
                            '<button class="btn btn-outline-secondary vela-part-clear" type="button" data-for="background" ' +
                                'title="Keep the original">&times;</button>' +
                        '</div>' +
                    '</div></div>' +
                // A picture behind the part, which is what "make this card a
                // photograph" means and the colour box above cannot say: the
                // background field takes a colour and refuses anything else,
                // deliberately, because it is written into a stylesheet.
                '<div class="form-group col-12 mb-2">' + designLabel('Background picture') +
                    '<div class="d-flex align-items-center" style="gap:8px;">' +
                        '<img class="vela-part-bg-thumb" src="' + escHtml(p.bgImage || '') + '" ' +
                            'style="width:56px;height:40px;object-fit:cover;border:1px solid #e9ecef;border-radius:4px;' +
                            'background:#f8f9fa;' + (p.bgImage ? '' : 'visibility:hidden;') + '">' +
                        '<button type="button" class="btn btn-outline-info btn-sm vela-part-bg-browse">' +
                            '<i class="fas fa-images mr-1"></i> ' + (p.bgImage ? 'Change' : 'Choose') + '</button>' +
                        (p.bgImage
                            ? '<button type="button" class="btn btn-outline-secondary btn-sm vela-part-bg-clear">Remove</button>'
                            : '') +
                        '<input type="hidden" class="vela-part-design" data-part-design="bgImage" ' +
                            'value="' + escHtml(p.bgImage || '') + '">' +
                    '</div></div>' +
                // Only worth asking once there is a picture to ask about.
                (p.bgImage
                    ? partSelect('bgFit', 'How it fits', ['cover', 'contain'], p.bgFit, 'cover') +
                      // Shows what is in force, not merely what was stored:
                      // a colour on its own means the default strength above.
                      partSelect('darken', 'Overlay strength', PART_DARKEN,
                          p.darken || (p.overlay ? OVERLAY_DEFAULT : ''), 'no overlay') +
                      // The colour of it. Black is what an overlay is for most
                      // of the time — making words readable — so it stays the
                      // answer when nothing is chosen, and a saved strength
                      // from before this existed keeps meaning what it meant.
                      '<div class="form-group col-md-6 mb-2">' + designLabel('Overlay colour') +
                          '<div class="input-group input-group-sm vela-colour-group">' +
                              '<div class="input-group-prepend"><span class="input-group-text p-0" style="overflow:hidden">' +
                                  '<input type="color" class="vela-part-swatch" data-for="overlay" ' +
                                      'value="' + escHtml(/^#[0-9a-f]{6}$/i.test(p.overlay || '') ? p.overlay : '#000000') + '" ' +
                                      'style="width:34px;height:29px;border:0;padding:0;background:none;cursor:pointer">' +
                              '</span></div>' +
                              '<input type="text" class="form-control vela-part-design" data-part-design="overlay" ' +
                                  'value="' + escHtml(p.overlay || '') + '" placeholder="Black">' +
                              '<div class="input-group-append">' +
                                  '<button class="btn btn-outline-secondary vela-part-clear" type="button" data-for="overlay" ' +
                                      'title="Black">&times;</button>' +
                              '</div>' +
                          '</div></div>'
                    : '') +
                partSelect('height', 'Height', PART_HEIGHTS, p.height) +
                partSelect('place', 'Content sits', Object.keys(PART_PLACES), p.place) +
                partSelect('padding', 'Inner spacing', PART_SPACES, p.padding) +
                partSelect('radius', 'Corners', PART_RADII, p.radius) +
                partSelect('size', 'Size', PART_SIZES, p.size) +
                partSelect('weight', 'Weight', PART_WEIGHTS, p.weight) +
                partSelect('style', 'Style', ['normal', 'italic'], p.style) +
                partSelect('align', 'Alignment', ['left', 'center', 'right'], p.align) +
                partSelect('lineHeight', 'Line height', PART_LINES, p.lineHeight) +
                partSelect('spaceBelow', 'Space below', PART_SPACES, p.spaceBelow) +
            '</div>' +
            (set ? '<button type="button" class="btn btn-link btn-sm px-0" id="vela-part-reset">' +
                'Clear this part\'s styling</button>' : '') +
            '</details>';
    }

    /**
     * Refresh only the controls for the selected part.
     *
     * Choosing a part must not redraw the preview: the preview is replaced
     * wholesale, and clicking a sentence to style it would throw away the caret
     * that same click had just placed in it.
     */
    /**
     * Redraw the panel around a new selection.
     *
     * What is in front of you decides what the panel shows — its wording, its
     * styling, the row it sits in — so a selection is not a detail of one
     * slot, it is the panel's subject.
     */
    function redrawPartPanel() {
        if (!_htmlDoc) return;

        // Whatever is typed but not yet written back would be lost in the
        // redraw; the document is the one place both sides agree on.
        applyDesign(applyImportedFields(_htmlDoc), collectDesign());

        var $root = $('#vela-design-root');
        if (!$root.length) return;

        // Where the caret was, so a redraw that lands mid-word puts it back.
        // The value survives on its own — it went into the document on the
        // line above — but the box holding it does not: it is a different
        // element afterwards, and typing carried on into nothing.
        var typing = keepTyping($root[0]);

        $root.replaceWith(renderDesignPanel(_htmlDoc));

        restoreTyping(typing);
    }

    /**
     * The box being typed in, if it is one of the panel's own.
     *
     * @return {{field: string, cls: string, start: number, end: number}|null}
     */
    function keepTyping(root) {
        var active = document.activeElement;

        if (!active || !root.contains(active) || !('selectionStart' in active)) {
            return null;
        }

        var field = $(active).closest('[data-field]').attr('data-field');
        var cls = (active.className || '').split(/\s+/).filter(function(name) {
            return name.indexOf('vela-field-') === 0;
        })[0];

        if (!field || !cls) {
            return null;
        }

        // selectionStart throws on an input whose type does not carry one —
        // a colour, a range — which is why this is wrapped rather than read.
        try {
            return { field: field, cls: cls, start: active.selectionStart, end: active.selectionEnd };
        } catch (e) {
            return null;
        }
    }

    /** Put the caret back where the redraw found it. */
    function restoreTyping(typing) {
        if (!typing) return;

        var box = document.querySelector('#vela-design-root [data-field="' + typing.field + '"] .' + typing.cls);
        if (!box) return;

        box.focus();

        try {
            box.setSelectionRange(typing.start, typing.end);
        } catch (e) {}
    }

    /**
     * The layout controls for a row, or for every row in the section.
     *
     * Elementor asks what you have selected and shows the controls for that;
     * a list of every row in the section, whatever you are working on, is the
     * thing that made this panel feel like a settings screen.
     */
    function layoutGroups(d, grids, onlyId) {
        return grids.filter(function(g) {
            if (onlyId) return g.id === onlyId;
            return g.count >= 2 && g.count <= 8 && g.label;
        }).slice(0, 6).map(function(g) {
            var columns = (d.grids || {})[g.id] || '';
            var layout = (d.layout || {})[g.id] || {};

            // Stacking is one column, so the arrangement and the column count
            // are the same choice and belong in the same list.
            var arrange = ['<option value="">Keep the original (' + g.count + ' across)</option>',
                '<option value="1"' + (String(columns) === '1' ? ' selected' : '') + '>Stacked, one under the other</option>'];
            for (var n = 2; n <= 6; n++) {
                arrange.push('<option value="' + n + '"' + (String(columns) === String(n) ? ' selected' : '') + '>' + n + ' across</option>');
            }

            var splits = ['<option value="">Even</option>'].concat(LAYOUT_SPLITS.map(function(v) {
                return '<option value="' + v + '"' + (layout.split === v ? ' selected' : '') + '>' + v.replace('/', ' / ') + '</option>';
            }));

            var gaps = ['<option value="">Keep the original</option>'].concat(LAYOUT_GAPS.map(function(v) {
                return '<option value="' + v + '"' + (layout.gap === v ? ' selected' : '') + '>' + v + '</option>';
            }));

            var aligns = [['', 'Keep the original'], ['start', 'Top'], ['center', 'Middle'], ['end', 'Bottom'], ['stretch', 'Same height']]
                .map(function(a) {
                    return '<option value="' + a[0] + '"' + (layout.align === a[0] ? ' selected' : '') + '>' + a[1] + '</option>';
                });

            return '<div class="col-12 mb-2 p-2" style="background:#f8f9fa;border-radius:6px;">' +
                '<div class="text-truncate mb-2" title="' + escHtml(g.label || g.id) + '" ' +
                    'style="font-size:.75rem;font-weight:600;color:#495057;">' +
                    '<i class="fas fa-table-columns mr-1"></i>' + escHtml(g.label || g.id) + '</div>' +
                '<div class="form-row">' +
                    '<div class="form-group col-md-6 mb-2">' + designLabel('Arrangement') +
                        '<select class="form-control form-control-sm vela-design" data-design-grid="' + escHtml(g.id) + '">' +
                        arrange.join('') + '</select>' +
                        // The same choice as a slider. Reading down a list to
                        // count cards across is the slow way to answer "how
                        // does four look"; dragging is the fast one, and the
                        // list stays for saying "keep the original".
                        '<div class="d-flex align-items-center mt-1" style="gap:8px;">' +
                            '<input type="range" class="form-range flex-grow-1 vela-grid-slider" ' +
                                'data-grid="' + escHtml(g.id) + '" min="1" max="6" step="1" ' +
                                'value="' + (parseInt(columns, 10) || g.count) + '">' +
                            '<span class="text-muted vela-grid-readout" style="font-size:.75rem;min-width:4.6em;text-align:right;">' +
                                (parseInt(columns, 10) || g.count) + ' across</span>' +
                        '</div>' +
                    '</div>' +
                    '<div class="form-group col-md-6 mb-2">' + designLabel('Widths') +
                        '<select class="form-control form-control-sm vela-layout" data-layout="split" data-grid="' + escHtml(g.id) + '"' +
                            (g.count === 2 ? '' : ' disabled title="Two columns only"') + '>' +
                        splits.join('') + '</select></div>' +
                    '<div class="form-group col-md-4 mb-2">' + designLabel('Gap') +
                        '<select class="form-control form-control-sm vela-layout" data-layout="gap" data-grid="' + escHtml(g.id) + '">' +
                        gaps.join('') + '</select></div>' +
                    '<div class="form-group col-md-4 mb-2">' + designLabel('Line up') +
                        '<select class="form-control form-control-sm vela-layout" data-layout="align" data-grid="' + escHtml(g.id) + '">' +
                        aligns.join('') + '</select></div>' +
                    '<div class="form-group col-md-4 mb-2 d-flex align-items-end">' +
                        '<div class="custom-control custom-checkbox">' +
                            '<input type="checkbox" class="custom-control-input vela-layout" data-layout="reverse" ' +
                                'data-grid="' + escHtml(g.id) + '" id="vela-rev-' + escHtml(g.id) + '"' + (layout.reverse ? ' checked' : '') + '>' +
                            '<label class="custom-control-label" for="vela-rev-' + escHtml(g.id) + '" style="font-size:.8rem;">Reverse order</label>' +
                        '</div>' +
                    '</div>' +
                '</div></div>';
        }).join('');
    }

    function renderDesignPanel(doc) {
        var wrapper = doc.querySelector('[data-vela-block]');
        if (!wrapper) return '';

        var d = readDesign(wrapper);
        var grids = gridElements(doc);

        var fonts = DESIGN_FONTS.map(function(f) {
            return '<option value="' + escHtml(f[0]) + '"' + (d.font === f[0] ? ' selected' : '') + '>' + escHtml(f[1]) + '</option>';
        }).join('');

        // Only the repeated rows a person would recognise. A comparison table
        // is dozens of "grids" of 18 and 36 cells whose only name would be
        // g7, g8, g9 — sixteen useless dropdowns burying the three that mean
        // something.
        var gridRows = layoutGroups(d, grids);

        var selected = _htmlSelected === null ? null : nodeAtPath(doc, _htmlSelected);
        if (selected && selected.hasAttribute('data-vela-block')) selected = null;

        // The row the selection sits in, so the layout tab talks about the
        // thing in front of you rather than every row in the section.
        var ownRow = null;
        for (var node = selected; node && !node.hasAttribute('data-vela-block'); node = node.parentElement) {
            if (node.hasAttribute('data-vela-grid')) { ownRow = node.getAttribute('data-vela-grid'); break; }
        }

        var sectionStyle = '<div class="form-row mt-2">' +
                designColourField('textColor', 'Text colour', d.textColor) +
                designColourField('background', 'Background', d.background) +
                '<div class="form-group col-md-6 mb-2">' + designLabel('Font') +
                    '<select class="form-control form-control-sm vela-design" data-design="font">' + fonts + '</select></div>' +
                designSizeField('headingSize', d.headingSize, 'col-md-6') +
                designSizeField('bodySize', d.bodySize, 'col-md-6') +
                designSizeField('padding', d.padding, 'col-md-6') +
                designSizeField('maxWidth', d.maxWidth, 'col-md-6') +
                '<div class="form-group col-md-6 mb-2">' + designLabel('Alignment') +
                    '<select class="form-control form-control-sm vela-design" data-design="align">' +
                        ['', 'left', 'center', 'right'].map(function(a) {
                            return '<option value="' + a + '"' + (d.align === a ? ' selected' : '') + '>' + (a === '' ? 'Keep the original' : a) + '</option>';
                        }).join('') +
                    '</select></div>' +
            '</div>';

        var fields = renderImportedFields(doc, selected);

        // A section is full of shapes that hold nothing — a scrim over a hero,
        // a grid line, a dot, a bit of an SVG — and pointing at one is easy,
        // because they lie on top of the thing somebody meant to point at.
        // Telling them to "pick something inside it" was a dead end: there IS
        // nothing inside, which is why they are here. What they want is the
        // card or the row the shape belongs to, so offer it.
        var outward = selected ? partWorthEditingAbove(doc, selected) : null;
        var emptyContent = '<div class="alert alert-light border py-2 mb-0"><small>' +
            (selected
                ? 'Nothing in this part is wording, a picture or a link — it is a shape the design draws. ' +
                  'Style it under <strong>Style</strong>' +
                  (outward
                      ? ', or <a href="#" class="vela-crumb" data-path="' + escHtml(outward.path) + '">edit the ' +
                        escHtml(outward.label.toLowerCase()) + ' it sits in</a>.'
                      : '.')
                : 'No editable wording was found in this section — its text sits inside markup this form cannot ' +
                  'take apart. Change it under "Edit the HTML directly" below.') +
            '</small></div>';

        var ownLayout = ownRow ? layoutGroups(d, grids, ownRow) : '';
        var restLayout = layoutGroups(d, grids);

        return '<div id="vela-design-root">' +
            renderBreadcrumb(doc, selected) +
            '<ul class="nav nav-tabs" id="vela-tabs">' +
                tabButton('content', 'Content', 'fa-pen') +
                tabButton('style', 'Style', 'fa-palette') +
                tabButton('layout', 'Layout', 'fa-table-columns') +
            '</ul>' +

            // Every tab is rendered and only hidden, never left out: the panel
            // is where a save reads its values from, and a control that is not
            // in the page is a choice quietly dropped.
            '<div class="vela-tab-body pt-3"' + (_htmlTab === 'content' ? '' : ' hidden') + ' data-tab="content">' +
                (selected
                    ? (fields || emptyContent + '<div id="vela-field-list"></div>')
                    // Nothing chosen yet: an invitation to point at something,
                    // with the whole section's wording folded away behind it.
                    // Opened flat, that list is a form to hunt through — 257
                    // rows on a pricing page — for a job the preview does in
                    // one click.
                    : '<div class="alert alert-light border py-2" style="font-size:.85rem;">' +
                        '<i class="fas fa-hand-pointer mr-1"></i> Click anything in the preview to work on it. ' +
                        'What you pick shows up here, with its own Style and Layout.' +
                      '</div>' +
                      (fields
                        ? '<details><summary style="cursor:pointer;font-size:.85rem;">' +
                            everythingInHereLabel(doc) + '</summary>' +
                            '<div class="mt-2">' + fields + '</div></details>'
                        : emptyContent + '<div id="vela-field-list"></div>')) +
            '</div>' +

            '<div class="vela-tab-body pt-3"' + (_htmlTab === 'style' ? '' : ' hidden') + ' data-tab="style">' +
                '<div id="vela-part-slot">' + renderPartDesign(doc) + '</div>' +
                '<details class="mb-3"' + (selected ? '' : ' open') + '>' +
                    '<summary style="cursor:pointer;font-weight:500;">' +
                        '<i class="fas fa-palette mr-1"></i> Whole section</summary>' +
                    sectionStyle +
                    renderHiddenParts(doc) +
                    '<button type="button" class="btn btn-link btn-sm px-0" id="vela-design-reset">Reset design to the original</button>' +
                '</details>' +
            '</div>' +

            '<div class="vela-tab-body pt-3"' + (_htmlTab === 'layout' ? '' : ' hidden') + ' data-tab="layout">' +
                (ownLayout || '') +
                (ownRow
                    ? '<details class="mb-2"><summary style="cursor:pointer;font-size:.85rem;">Other rows in this section</summary>' +
                        '<div class="form-row mt-2">' + restLayout + '</div></details>'
                    : (restLayout
                        ? '<div class="form-row">' + restLayout + '</div>'
                        : '<div class="alert alert-light border py-2 mb-0"><small>This section has no row of ' +
                          'columns to rearrange.</small></div>')) +
            '</div>' +
            '</div>';
    }

    function tabButton(name, label, icon) {
        return '<li class="nav-item">' +
            '<a class="nav-link' + (_htmlTab === name ? ' active' : '') + '" href="#" data-vela-tab="' + name + '" ' +
                'style="padding:.35rem .7rem;font-size:.85rem;">' +
                '<i class="fas ' + icon + ' mr-1"></i>' + label +
            '</a></li>';
    }

    /**
     * Where the selection sits, and a way back up.
     *
     * Reaching a card by aiming at the few pixels of padding around its
     * heading is the game this replaces: every ancestor is one click.
     */
    function renderBreadcrumb(doc, selected) {
        var crumbs = [{ path: null, label: 'Section' }];

        if (selected) {
            var chain = [];
            for (var node = selected; node && !node.hasAttribute('data-vela-block'); node = node.parentElement) {
                chain.unshift(node);
            }
            var path = [];
            chain.forEach(function(node) {
                var parent = node.parentElement;
                path.push(Array.prototype.indexOf.call(parent.children, node));
                crumbs.push({ path: path.join('/'), label: partName(node) });
            });
        }

        return '<nav class="mb-2 text-truncate" style="font-size:.75rem;color:#6c757d;">' +
            crumbs.map(function(c, i) {
                var last = i === crumbs.length - 1;
                var label = escHtml(c.label);
                return (last
                    ? '<span style="color:#212529;font-weight:600;">' + label + '</span>'
                    : '<a href="#" class="vela-crumb" data-path="' + escHtml(c.path === null ? '' : c.path) + '">' + label + '</a>');
            }).join('<span class="mx-1">›</span>') +
            '</nav>';
    }

    /**
     * The nearest thing above this one that has something to edit in it.
     *
     * Same path form as the breadcrumb, so the link it fills in is the crumb
     * handler's own and there is nothing new to wire up. Stops at the section
     * wrapper, which the breadcrumb already offers as "Section".
     *
     * @return {{path: string, label: string}|null}
     */
    function partWorthEditingAbove(doc, selected) {
        var path = [];

        for (var node = selected.parentElement; node && !node.hasAttribute('data-vela-block'); node = node.parentElement) {
            if (!node.querySelector('[data-vela-field]') && !node.hasAttribute('data-vela-field')) {
                continue;
            }

            for (var walk = node; walk && !walk.hasAttribute('data-vela-block'); walk = walk.parentElement) {
                path.unshift(Array.prototype.indexOf.call(walk.parentElement.children, walk));
            }

            return { path: path.join('/'), label: partName(node) };
        }

        return null;
    }

    /** What to call a part in the breadcrumb. */
    function partName(el) {
        var tag = el.tagName.toLowerCase();
        if (/^h[1-6]$/.test(tag)) return 'Heading';
        if (tag === 'p') return 'Text';
        if (tag === 'img') return 'Image';
        if (tag === 'a') return 'Link';
        if (tag === 'button') return 'Button';
        if (tag === 'form') return 'Form';
        if (tag === 'ul' || tag === 'ol') return 'List';
        if (tag === 'li') return 'List item';
        if (el.hasAttribute('data-vela-grid')) return 'Row';
        if (el.hasAttribute('data-vela-card')) return 'Card';
        if (el.querySelector && el.querySelector('[data-vela-field]')) return 'Group';
        return tag === 'section' ? 'Section part' : 'Block';
    }

    /**
     * The "leave this out" controls.
     *
     * Copied sections carry things a site does not want — a field asking for a
     * company website, a promo strip, a whole column. Removing them from the
     * markup would be a one-way door, so they are only hidden: the part stays
     * in the block and comes back the moment it is shown again.
     */
    function renderHiddenParts(doc) {
        var rows = _htmlHidden.map(function(id) {
            var attribute = id.charAt(0) === 'f' ? 'data-vela-field' : 'data-vela-part';
            var el = doc.querySelector('[' + attribute + '="' + id + '"]');
            var label = el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
            if (!label && el) label = '<' + el.tagName.toLowerCase() + '>';
            return '<li class="d-flex align-items-center justify-content-between py-1" style="border-bottom:1px solid #f1f3f5;">' +
                '<span class="text-truncate" style="font-size:.8rem;">' + escHtml(label || id) + '</span>' +
                '<button type="button" class="btn btn-link btn-sm p-0 vela-part-show" data-target="' + escHtml(id) + '">Show again</button>' +
                '</li>';
        }).join('');

        // No mode to switch on: pointing at a part in the preview is what
        // offers its controls. All that is left here is what came out and the
        // way back in.
        return '<div class="mt-2 mb-2">' +
            '<div class="text-muted" style="font-size:.75rem;">' +
                'Click any wording in the preview to rewrite it, or a picture to swap it. ' +
                'Point at a part to drag it into a new place, or press Backspace to leave it out — ' +
                'nothing is deleted, and whatever you take out is listed here.' +
            '</div>' +
            (_htmlMoveUnavailable ? '<div class="alert alert-warning py-1 mt-2 mb-0" style="font-size:.75rem;">' +
                '<i class="fas fa-exclamation-triangle mr-1"></i> Dragging needs the SortableJS file, which the preview ' +
                'could not load. Check that the admin page can reach it, then reopen this section.' +
                '</div>' : '') +
            (rows ? '<ul class="list-unstyled mt-2 mb-0">' + rows + '</ul>' : '') +
            '</div>';
    }

    /**
     * Mark the element a click landed on so it can be referred to later.
     *
     * The preview is a copy, so a click there comes back as a position path
     * ("3/1/0") into the wrapper. The same path is walked in the block's own
     * document and the element found gets a part id, which is what the hidden
     * list and the generated CSS use from then on.
     */
    /** Walk a position path — "3/1/0" — down from the section wrapper. */
    function nodeAtPath(doc, path) {
        var node = doc.querySelector('[data-vela-block]');
        if (!node) return null;

        var steps = String(path).split('/').filter(function(step) { return step !== ''; });
        for (var i = 0; i < steps.length; i++) {
            node = node.children[parseInt(steps[i], 10)];
            if (!node) return null;
        }
        return node;
    }

    function markPartAtPath(doc, path) {
        // Past the link wrapper, for the same reason selectedPartId is: hiding
        // the wrapper would work by accident (display:none hides a subtree
        // whatever the element is) and styling it would not work at all.
        var node = throughLinkWrap(nodeAtPath(doc, path));
        if (!node) return null;

        // Never the wrapper itself: hiding that hides the whole section, which
        // is what deleting the block is for.
        if (!node.parentElement || node.hasAttribute('data-vela-block')) return null;

        var field = node.getAttribute('data-vela-field');
        if (field) return field;

        var existing = node.getAttribute('data-vela-part');
        if (existing) return existing;

        var next = 1;
        Array.prototype.forEach.call(doc.querySelectorAll('[data-vela-part]'), function(el) {
            var n = parseInt((el.getAttribute('data-vela-part') || '').slice(1), 10);
            if (n >= next) next = n + 1;
        });
        var id = 'p' + next;
        node.setAttribute('data-vela-part', id);

        return id;
    }

    /** The next free number for one of the importer's id attributes. */
    function nextImportedId(doc, attribute, prefix) {
        var next = 1;
        Array.prototype.forEach.call(doc.querySelectorAll('[' + attribute + ']'), function(el) {
            var n = parseInt((el.getAttribute(attribute) || '').slice(prefix.length), 10);
            if (n >= next) next = n + 1;
        });
        return next;
    }

    /**
     * Give a copied part ids of its own.
     *
     * The ids are what the form rows, the design CSS and the hidden list are
     * keyed by, so a copy carrying the original's would not be a second card:
     * editing either row would write to both, hiding one would hide both, and
     * the form would show two rows fighting over the same wording.
     */
    function freshenImportedIds(doc, node) {
        [['data-vela-field', 'f'], ['data-vela-part', 'p'], ['data-vela-grid', 'g']].forEach(function(pair) {
            var attribute = pair[0], prefix = pair[1];
            var next = nextImportedId(doc, attribute, prefix);
            var targets = node.hasAttribute(attribute) ? [node] : [];
            targets = targets.concat(Array.prototype.slice.call(node.querySelectorAll('[' + attribute + ']')));
            targets.forEach(function(el) { el.setAttribute(attribute, prefix + (next++)); });
        });
    }

    /**
     * Put a second copy of a part straight after it.
     *
     * A section copied from another site is rarely missing an empty box — what
     * it is missing is a fourth card like the three already there. A copy
     * arrives with the original's classes and proportions, so it looks right
     * before a word of it has been changed.
     *
     * Returns the new part's path, so it can be the one left selected.
     */
    /**
     * Put a chosen picture into the part that was pointed at.
     *
     * The <img> is written with the marks the form reads — a field id and an
     * "image linkable" kind — because those are only ever added when a section
     * is imported. One typed into the HTML by hand renders on the page and can
     * then be neither swapped by clicking it nor given a link, which is the
     * trap this exists to spare people.
     *
     * Where it goes is asked rather than assumed. It used to be the last thing
     * inside, always, which meant a picture meant for the top of a card had to
     * be dragged there every time.
     *
     * `how` is one of top, bottom, before, after. A box that holds things
     * takes the first two; anything else — a heading, a picture — takes the
     * other two, since a picture appended to a heading would land between the
     * words. An answer that does not suit what was pointed at falls back to
     * the one that does.
     *
     * @return {string|null} the new picture's path, so it can be selected
     */
    function insertPictureAt(path, media, how) {
        var node = nodeAtPath(_htmlDoc, path);
        if (!node || !media || !media.url) return null;

        // A picture put in the wrapper would be a sibling of the card rather
        // than something inside it — inside the link, outside the box.
        node = throughLinkWrap(node);

        var img = _htmlDoc.createElement('img');
        img.setAttribute('src', media.url);
        img.setAttribute('alt', media.alt || '');
        // max-width, not width: the size control writes `width:N%` and reads
        // its absence as 100%, so a picture arriving with one already set
        // would show as sized when it is not. This only stops it overflowing
        // the card it was put in.
        img.setAttribute('style', 'max-width:100%;height:auto');
        img.setAttribute('data-vela-field', 'f' + nextImportedId(_htmlDoc, 'data-vela-field', 'f'));
        img.setAttribute('data-vela-field-kind', 'image linkable');

        var holds = node.children.length > 0 && !VOID_TAGS.test(node.tagName);

        if (holds && how === 'top') {
            node.insertBefore(img, node.firstChild);
        } else if (holds) {
            node.appendChild(img);
        } else if (!node.parentElement) {
            return null;
        } else if (how === 'before') {
            node.parentElement.insertBefore(img, node);
        } else {
            node.parentElement.insertBefore(img, node.nextSibling);
        }

        return importedPathOf(img);
    }

    /** Tags that cannot hold anything, whatever their children say. */
    var VOID_TAGS = /^(img|br|hr|input|source|track|area|col|embed|wbr)$/i;

    /**
     * Where a node sits, in the same form nodeAtPath() reads.
     *
     * Child indexes from the section wrapper down, which is what the preview
     * sends and what the selection, the per-part styling and the hidden list
     * are all keyed by.
     */
    function importedPathOf(el) {
        var steps = [];

        for (var node = el; node && !node.hasAttribute('data-vela-block'); node = node.parentElement) {
            if (!node.parentElement) return null;
            steps.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
        }

        return steps.join('/');
    }

    function duplicateImportedPart(path) {
        var node = nodeAtPath(_htmlDoc, path);
        if (!node || !node.parentElement || node.hasAttribute('data-vela-block')) return null;

        var copy = node.cloneNode(true);
        // Renumbered before it joins the document, so the scan for the highest
        // id in use cannot count the copy's borrowed ones.
        freshenImportedIds(_htmlDoc, copy);
        node.parentElement.insertBefore(copy, node.nextSibling);

        // It lands directly after the original, so only the last step of the
        // path changes and nothing before it moves.
        var steps = String(path).split('/');
        steps[steps.length - 1] = String(parseInt(steps[steps.length - 1], 10) + 1);
        return steps.join('/');
    }

    /**
     * Move one part to another place — in its own box, or into another one.
     *
     * The ids the form, the design CSS and the hidden list are keyed by sit on
     * the elements themselves, so a moved element takes its wording, its
     * picture and its styling along and none of those lists need renumbering.
     * That is also why an arrangement needs no store of its own: the markup IS
     * the arrangement, and this moves a node in it.
     *
     * Both paths are the ones the preview measured BEFORE it moved anything,
     * so they are resolved against this document before it moves anything
     * either.
     *
     * @return the moved element, or null
     */
    function moveImportedPart(fromPath, from, toPath, to) {
        var source = nodeAtPath(_htmlDoc, fromPath);
        var target = nodeAtPath(_htmlDoc, toPath);
        if (!source || !target) return null;

        var moved = source.children[from];
        if (!moved || from < 0 || to < 0) return null;

        // A box cannot be dropped inside itself, and Sortable's own guard
        // against it only covers what it can see.
        if (moved === target || moved.contains(target)) return null;

        if (source === target) {
            if (from === to || to >= source.children.length) return null;

            // Taking the element out shifts everything after it up by one, so
            // a move to the right lands one place short without this.
            var kids = source.children;
            source.insertBefore(moved, kids[to > from ? to + 1 : to] || null);

            return moved;
        }

        // Into a different box the index is read straight: the element now at
        // that position is the one the moved part goes in front of, and taking
        // it out of the box it came from shifts nothing here.
        target.insertBefore(moved, target.children[to] || null);

        return moved;
    }

    function collectDesign() {
        var design = { grids: {}, hidden: _htmlHidden.slice(), parts: _htmlPartStyles };
        $('.vela-design').each(function() {
            var $el = $(this);
            var value = $el.val();

            if ($el.data('design-grid')) {
                if (value) design.grids[$el.data('design-grid')] = value;
                return;
            }

            var name = $el.data('design');
            // "Custom…" hands over to the box beside it.
            if (value === '__custom') {
                value = $('[data-design-custom="' + name + '"]').val();
            }
            if (value) design[name] = value;
        });
        $('.vela-layout').each(function() {
            var $el = $(this);
            var id = $el.data('grid');
            var key = $el.data('layout');
            var value = $el.is(':checkbox') ? $el.is(':checked') : $el.val();
            if (!id || !key || !value) return;
            design.layout = design.layout || {};
            design.layout[id] = design.layout[id] || {};
            design.layout[id][key] = value;
        });

        if (!Object.keys(design.grids).length) delete design.grids;
        if (!Object.keys(design.parts).length) delete design.parts;
        return design;
    }

    function toggleHiddenPart(id) {
        if (!id) return;
        var at = _htmlHidden.indexOf(id);
        if (at > -1) _htmlHidden.splice(at, 1);
        else _htmlHidden.push(id);
        redrawImportedEditor();
    }

    /**
     * Redraw the form and the design panel from the current document.
     *
     * Hiding a part changes both lists, and rebuilding them by hand from
     * three places is how they drift apart. The values already typed are
     * written into the document first so nothing is lost in the redraw.
     */
    function redrawImportedEditor(fromDoc) {
        if (!_htmlDoc) return;

        // `fromDoc` means the document is already the truth and the form is
        // stale — the case after an undo.
        if (!fromDoc) applyDesign(applyImportedFields(_htmlDoc), collectDesign());

        var $panel = $('#block-edit-content');
        var scroll = $panel.scrollTop();
        // The panel holds the wording list inside its Content tab now, so one
        // redraw covers both; replacing the list separately afterwards put a
        // second copy of it on the page.
        $panel.find('#vela-design-root').replaceWith(renderDesignPanel(_htmlDoc));
        $panel.scrollTop(scroll);

        refreshImportedPreview();
    }

    PageEditor.registerBlockType('html', {
        icon: 'fa-code',
        label: 'Custom HTML',
        defaults: { content: { html: '' }, settings: {} },
        renderPreview: function(block) {
            var htmlContent = (block.content && block.content.html) ? block.content.html : '';

            // An imported section is styled by the page's own stylesheet, and
            // dropping it straight into the admin showed it stripped of every
            // rule — a wall of bullet points nobody could recognise as their
            // page. Rendered in a frame with that stylesheet, it looks like
            // what it is.
            if (htmlContent.indexOf('data-vela-field') > -1 || /class="[^"]*vela-import-/.test(htmlContent)) {
                var doc = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;overflow-x:hidden}' +
                    pageCustomCss() + '</style></head><body>' + htmlContent + '</body></html>';
                return '<div style="border:1px solid #e9ecef;border-radius:4px;overflow:hidden;background:#fff;position:relative;">' +
                    '<iframe class="vela-import-thumb" style="width:100%;height:260px;border:0;display:block;" srcdoc="' + escHtml(doc) + '"></iframe>' +
                    '<div style="position:absolute;inset:0;"></div>' +
                    '</div>';
            }

            return '<div style="border:1px solid #e9ecef;border-radius:4px;padding:8px;background:#fafafa;">' + htmlContent + '</div>';
        },
        renderEditor: function(block) {
            var html = block.content && block.content.html ? block.content.html : '';
            _htmlDoc = upgradeImportedBlock(parseBlockHtml(html));
            _htmlMoveUnavailable = false;
            _htmlSelected = null;
            _htmlPartStyles = {};
            _blockHistory = newHistory();
            var opened = readDesign(_htmlDoc.querySelector('[data-vela-block]'));
            _htmlHidden = (opened.hidden || []).slice();
            _htmlPartStyles = JSON.parse(JSON.stringify(opened.parts || {}));
            var fields = renderImportedFields(_htmlDoc);
            var imported = !!_htmlDoc.querySelector('[data-vela-block]');
            _htmlHasFields = !!fields || imported;

            // A plain hand-written HTML block: the textarea is all there is.
            if (!fields && !imported) {
                return '<div class="form-group"><label>Custom HTML</label>' +
                    '<div class="alert alert-warning py-1 mb-2"><small><i class="fas fa-exclamation-triangle"></i> This content will be rendered as-is. Use with caution.</small></div>' +
                    '<textarea class="form-control vela-code-input" id="html-content" rows="10" spellcheck="false" data-code-mode="html">' + escHtml(html) + '</textarea></div>';
            }

            // An imported section always gets the preview and the design
            // controls, even when nothing in it was recognised as editable
            // wording — otherwise a section like a bare headline dropped the
            // user back to a textarea of raw markup with no way to see it.
            return '<div class="mb-2 text-muted" style="font-size:.85rem;">' +
                    '<i class="fas fa-wand-magic-sparkles mr-1"></i> Imported section — work on it straight in the preview: ' +
                    'click wording to rewrite it, click a picture to swap it, and point at any part to drag it ' +
                    'somewhere else or leave it out. The design is below; anything left blank keeps the original.' +
                '</div>' +
                '<iframe id="vela-html-preview" style="width:100%;height:300px;border:1px solid #e9ecef;border-radius:4px;background:#fff;margin-bottom:12px;"></iframe>' +
                renderDesignPanel(_htmlDoc) +
                '<details class="mt-3"><summary style="cursor:pointer;font-weight:500;font-size:.9em;">' +
                    '<i class="fas fa-code mr-1"></i> Edit the HTML directly</summary>' +
                    '<textarea class="form-control vela-code-input mt-2" id="html-content" rows="10" spellcheck="false" data-code-mode="html">' + escHtml(html) + '</textarea>' +
                '</details>';
        },
        initEditor: function(block) {
            if (!$('#vela-html-preview').length) return;

            // Bound fresh each time the dialog opens. Without clearing, the
            // handlers stack up: the second time a section was opened, one
            // click on "leave this out" ran the toggle twice and the part
            // stayed exactly as it was.
            $('#block-edit-content').off('.velaImported');
            $('#vela-field-list').off('.velaImported');
            $(window).off('.velaImported');

            refreshImportedPreview();

            // Delegated from the panel, not from the list. Every redraw
            // replaces the list wholesale, which threw away any handler bound
            // to it: after hiding a part — or copying one — typing in these
            // rows quietly stopped reaching the section.
            $('#block-edit-content').on('input.velaImported',
                '#vela-field-list .vela-field-text, #vela-field-list .vela-field-href, ' +
                '#vela-field-list .vela-field-src, #vela-field-list .vela-field-alt, ' +
                '#vela-field-list .vela-field-placeholder', function() {
                if ($(this).hasClass('vela-field-src')) {
                    $(this).closest('[data-field]').find('.vela-field-thumb').attr('src', $(this).val());
                }
                scheduleImportedPreview();
            });

            $('#block-edit-content').on('input.velaImported', '#vela-field-list .vela-field-width', function() {
                $(this).closest('[data-field]').find('.vela-field-width-readout').text($(this).val() + '%');
                scheduleImportedPreview();
            });

            $('#block-edit-content').on('change.velaImported', '#vela-field-list .vela-field-newtab', function() {
                scheduleImportedPreview();
            });

            $('#block-edit-content').on('click.velaImported', '[data-vela-tab]', function(e) {
                e.preventDefault();
                _htmlTab = $(this).data('vela-tab');
                $('#vela-tabs .nav-link').removeClass('active');
                $(this).addClass('active');
                $('.vela-tab-body').each(function() {
                    $(this).attr('hidden', $(this).data('tab') === _htmlTab ? null : 'hidden');
                });
            });

            $('#block-edit-content').on('click.velaImported', '.vela-crumb', function(e) {
                e.preventDefault();
                var path = $(this).data('path');
                _htmlSelected = (path === '' || path === undefined) ? null : String(path);
                redrawPartPanel();
                // The preview holds the same selection, so it has to hear about
                // one made from the breadcrumb.
                refreshImportedPreview();
            });

            $('#block-edit-content').on('change.velaImported', '.vela-layout', function() { scheduleImportedPreview(); });

            // The slider drives the select rather than the design map, so the
            // two can never disagree about how many columns the row has.
            $('#block-edit-content').on('input.velaImported', '.vela-grid-slider', function() {
                var $slider = $(this);
                var value = String(parseInt($slider.val(), 10));
                $slider.closest('.form-group').find('.vela-grid-readout')
                    .text(value + (value === '1' ? ' — stacked' : ' across'));
                $slider.closest('.form-group')
                    .find('.vela-design[data-design-grid="' + $slider.data('grid') + '"]')
                    .val(value).trigger('change');
            });

            $('#block-edit-content').on('change.velaImported input.velaImported', '.vela-design, .vela-design-custom', function() {
                var $el = $(this);
                var name = $el.data('design');

                // Show the free-text box only while "Custom…" is chosen, and
                // keep the swatch in step with a hex typed by hand.
                if ($el.is('select') && name) {
                    var $custom = $('[data-design-custom="' + name + '"]');
                    if ($el.val() === '__custom') { $custom.removeAttr('hidden').focus(); }
                    else { $custom.attr('hidden', 'hidden').val(''); }
                }
                if (name && /^#[0-9a-fA-F]{6}$/.test($el.val() || '')) {
                    $('[data-swatch-for="' + name + '"]').val($el.val());
                }

                scheduleImportedPreview();
            });

            $('#block-edit-content').on('input.velaImported change.velaImported', '.vela-design-swatch', function() {
                $('[data-design="' + $(this).data('swatch-for') + '"]').val($(this).val());
                scheduleImportedPreview();
            });

            $('#block-edit-content').on('click.velaImported', '.vela-field-visibility', function() {
                toggleHiddenPart($(this).data('target'));
            });

            $('#block-edit-content').on('click.velaImported', '.vela-part-show', function() {
                toggleHiddenPart($(this).data('target'));
            });

            // The picture behind a part. Written into the part's styling
            // rather than into the markup, so it can be taken off again in
            // one press and the section is left as it was found.
            $('#block-edit-content').on('click.velaImported', '.vela-part-bg-browse', function() {
                openMediaBrowser(function(media) {
                    if (!media || !media.url) return;
                    setPartStyle('bgImage', media.url);
                });
            });

            $('#block-edit-content').on('click.velaImported', '.vela-part-bg-clear', function() {
                setPartStyle('bgImage', '');
            });

            // Styling one part. The id is minted here rather than on selection,
            // so merely looking at a part leaves the markup alone.
            $('#block-edit-content').on('change.velaImported input.velaImported', '.vela-part-design', function() {
                var id = selectedPartId(_htmlDoc, true);
                if (!id) return;

                var values = _htmlPartStyles[id] || {};
                $('#vela-part-design').find('.vela-part-design').each(function() {
                    var name = $(this).data('part-design');
                    var value = ($(this).val() || '').trim();
                    if (value) values[name] = value; else delete values[name];
                });

                // A colour chosen for the overlay means an overlay, and the
                // strength beside it has to say so — it read "no overlay"
                // while a 40% one was on screen, which is the panel lying
                // about what it just did. Written in rather than defaulted
                // quietly, and only the once, so changing it afterwards
                // sticks.
                var filledIn = false;
                if (values.overlay && !values.darken) {
                    values.darken = OVERLAY_DEFAULT;
                    filledIn = true;
                }

                if (Object.keys(values).length) _htmlPartStyles[id] = values;
                else delete _htmlPartStyles[id];

                if (filledIn) {
                    redrawPartPanel();
                    refreshImportedPreview();
                    return;
                }

                // Each swatch follows its own field: there are two of them now,
                // and keeping them both on the text colour meant the
                // background picker showed the wrong colour the moment a hex
                // was typed.
                ['color', 'background'].forEach(function(name) {
                    if (!/^#[0-9a-fA-F]{6}$/.test(values[name] || '')) return;
                    $('#vela-part-design').find(partSwatchSelector(name)).val(values[name]);
                });
                $('#vela-part-design').attr('data-part-id', id);
                scheduleImportedPreview();
            });

            $('#block-edit-content').on('input.velaImported change.velaImported', '.vela-part-swatch', function() {
                var name = $(this).data('for') || 'color';
                $('#vela-part-design').find('[data-part-design="' + name + '"]').val($(this).val()).trigger('change');
            });

            $('#block-edit-content').on('click.velaImported', '.vela-part-clear', function() {
                var name = $(this).data('for') || 'color';
                $('#vela-part-design').find('[data-part-design="' + name + '"]').val('').trigger('change');
            });

            $('#block-edit-content').on('click.velaImported', '#vela-part-reset', function() {
                var id = selectedPartId(_htmlDoc, false);
                if (id) delete _htmlPartStyles[id];
                redrawImportedEditor();
            });

            $(window).on('message.velaImported', function(event) {
                var data = event.originalEvent && event.originalEvent.data;
                if (!data || !_htmlDoc) return;

                if (data.velaUndo) {
                    if (data.velaUndo.redo) runRedo(); else runUndo();
                    return;
                }

                // The shortcut belongs to whatever is wrapped around the editor,
                // which knows how the page is saved; this only carries it back
                // out of the frame.
                if (data.velaSave) {
                    $(document).trigger('vela:request-save');
                    return;
                }

                // Remembered out here, because the preview it was chosen in is
                // thrown away and rebuilt on the next change.
                if ('velaSelect' in data) {
                    // The preview re-pins whatever it was told was selected
                    // every time it reloads, and it reloads 350ms after every
                    // keystroke — so most of these arrive saying nothing has
                    // changed, and the redraw they used to cause replaced the
                    // box being typed into. Measured in Chrome: type a URL
                    // into a card's link, pause for a third of a second, and
                    // the input is a different element with the focus gone.
                    // Which is why a link could not be typed at all.
                    if (data.velaSelect === _htmlSelected) return;

                    _htmlSelected = data.velaSelect;
                    redrawPartPanel();
                    return;
                }

                // Everything past this point changes the section — wording,
                // images, parts being duplicated or moved — and none of it
                // passes through a form field, so it would not otherwise count
                // as work worth warning about on the way out.
                if (!('velaMoveUnavailable' in data)) {
                    _blockEditTouched = true;
                }

                // Carries nothing but that fact.
                if (data.velaTouched) return;

                // Wording typed into the preview. The form row is the one place
                // the block is read back from, so the edit lands there and the
                // saved markup is rewritten — but the preview is left alone, or
                // the caret would jump to the top of the section mid-sentence.
                if (data.velaText && data.velaText.field) {
                    var $richRow = $('#vela-field-list [data-field="' + data.velaText.field + '"]');
                    var $text = $richRow.find('.vela-field-text');
                    if ($text.length) {
                        var clean = sanitizeRichHtml(data.velaText.html);
                        if ($richRow.attr('data-html') !== clean) {
                            $richRow.attr('data-html', clean);
                            $text.val(plainFromHtml(clean, !!data.velaText.multiline));
                            writeImportedHtml();
                        }
                    }
                    return;
                }

                // A picture is the one thing that cannot be typed, so clicking
                // it opens the library instead. This one does redraw: the new
                // picture has to appear, and nothing is being typed.
                if (data.velaImage && data.velaImage.field) {
                    var $row = $('#vela-field-list [data-field="' + data.velaImage.field + '"]');
                    if ($row.length) {
                        openMediaBrowser(function(media) {
                            $row.find('.vela-field-src').val(media.url);
                            $row.find('.vela-field-thumb').attr('src', media.url);
                            if (media.alt && !$row.find('.vela-field-alt').val()) {
                                $row.find('.vela-field-alt').val(media.alt);
                            }
                            refreshImportedPreview();
                        });
                    }
                    return;
                }

                if (typeof data.velaPick === 'string') {
                    var id = markPartAtPath(_htmlDoc, data.velaPick);
                    if (id) {
                        // Nothing is left holding a part that is no longer
                        // shown: the redraw hands the choice back, and handed
                        // back onto something now display:none it put the bar
                        // on a box of no size, in the corner of the section.
                        if (_htmlHidden.indexOf(id) === -1) _htmlSelected = null;
                        toggleHiddenPart(id);
                    }
                    return;
                }

                // The media library, then the picture lands in the part that
                // was pointed at and becomes the selection — so its size, its
                // alt text and its link are the next thing in front of you,
                // and it can be dragged into place from where it landed.
                if (typeof data.velaPicture === 'string') {
                    var where = data.velaPicture;
                    var how = data.how || 'bottom';

                    openMediaBrowser(function(media) {
                        if (!media || !media.url) return;

                        _blockEditTouched = true;

                        // Behind it rather than in it: the same picture, said
                        // as styling, which is what the Style tab's own
                        // control writes. Selecting the part first is what
                        // setPartStyle() works from.
                        if (how === 'background') {
                            _htmlSelected = where;
                            // And open the tab the thing just done is adjusted
                            // on. Everything a background picture then wants
                            // asking — how it fits, what colour sits over it —
                            // is in Style, while the panel stayed on Content:
                            // the picture appeared and its controls did not,
                            // which is why they were reported missing twice.
                            _htmlTab = 'style';
                            setPartStyle('bgImage', media.url);
                            return;
                        }

                        var placed = insertPictureAt(where, media, how);
                        if (placed === null) return;

                        _htmlSelected = placed;
                        redrawPartPanel();
                        refreshImportedPreview();
                    });
                    return;
                }

                if (data.velaMoveUnavailable && !_htmlMoveUnavailable) {
                    _htmlMoveUnavailable = true;
                    redrawImportedEditor();
                    return;
                }

                // A move can change which grids the design panel offers, so the
                // whole editor is redrawn rather than only the preview.
                // The copy becomes the selected one: it is what the next thing
                // you do — rewriting its wording — is meant to land on.
                if (typeof data.velaDuplicate === 'string') {
                    var made = duplicateImportedPart(data.velaDuplicate);
                    if (made !== null) {
                        _htmlSelected = made;
                        redrawImportedEditor();
                    }
                    return;
                }

                if (data.velaMove && data.velaMove.from && data.velaMove.to) {
                    var moved = moveImportedPart(
                        String(data.velaMove.from.container || ''), data.velaMove.from.index,
                        String(data.velaMove.to.container || ''), data.velaMove.to.index
                    );

                    if (moved) {
                        // Follow the part to where it landed, so the redraw
                        // hands the choice back on the moved element rather
                        // than on whatever now sits at the old position.
                        // Read off the element itself: moving a card into a
                        // box that sat after it moves that box too, and the
                        // path the drop was described by no longer names it.
                        _htmlSelected = importedPathOf(moved);
                        // Shown on the moved card, not held there: the pointer
                        // is in the section and the next card is what it is
                        // reaching for.
                        _htmlSelectedHold = false;
                        redrawImportedEditor();
                    }
                }
            });

            $('#block-edit-content').on('click.velaImported', '.vela-design-clear', function() {
                $('[data-design="' + $(this).data('clear-for') + '"]').val('');
                refreshImportedPreview();
            });

            $('#block-edit-content').on('click.velaImported', '#vela-design-reset', function() {
                $('.vela-design').val('');
                $('.vela-design-custom').val('').attr('hidden', 'hidden');
                $('.vela-layout').not(':checkbox').val('');
                $('.vela-layout:checkbox').prop('checked', false);
                _htmlHidden = [];
                _htmlPartStyles = {};
                redrawImportedEditor();
            });

            $('#block-edit-content').on('click.velaImported', '#vela-field-list .vela-field-browse', function() {
                var $row = $(this).closest('[data-field]');
                openMediaBrowser(function(media) {
                    $row.find('.vela-field-src').val(media.url);
                    $row.find('.vela-field-thumb').attr('src', media.url);
                    if (media.alt && !$row.find('.vela-field-alt').val()) $row.find('.vela-field-alt').val(media.alt);
                    refreshImportedPreview();
                });
            });

            // Editing the markup by hand rebuilds the form from it, so the two
            // never drift apart.
            $('#html-content').on('change.velaImported', function() {
                _htmlDoc = parseBlockHtml($(this).val());
                $('#vela-field-list').replaceWith(renderImportedFields(_htmlDoc) || '<div id="vela-field-list"></div>');
                refreshImportedPreview();
            });
        },
        collectData: function(block) {
            // A plain HTML block is still edited in the textarea; only a block
            // with importer marks is rebuilt from the form.
            var html = (_htmlHasFields && _htmlDoc)
                ? serializeBlockHtml(applyDesign(applyImportedFields(_htmlDoc), collectDesign()))
                : $('#html-content').val();

            return {
                content: { html: html },
                settings: block.settings
            };
        }
    });

    PageEditor.registerBlockType('accordion', {
        icon: 'fa-list-ul',
        label: 'Accordion Q&A',
        defaults: { content: { items: [] }, settings: { first_open: true } },
        renderPreview: function(block) {
            var items = (block.content && block.content.items) ? block.content.items : [];
            var settings = block.content && block.content.settings ? block.content.settings : {};
            if (!items.length) return '<em>No accordion items</em>';
            var accHtml = '';
            items.forEach(function(item, idx) {
                var isOpen = (idx === 0 && settings.first_open);
                var bodyStyle = isOpen
                    ? 'max-height:2000px;padding:10px 15px;overflow:hidden;transition:max-height 0.3s ease,padding 0.3s ease;'
                    : 'max-height:0;overflow:hidden;transition:max-height 0.3s ease,padding 0.3s ease;padding:0 15px;';
                var chevronStyle = isOpen ? 'transform:rotate(180deg);transition:transform 0.3s;' : 'transition:transform 0.3s;';
                var itemClass = 'admin-acc-item' + (isOpen ? ' open' : '');
                accHtml += '<div class="' + itemClass + '">' +
                    '<div class="admin-acc-header" style="padding:10px 15px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;margin-bottom:2px;font-weight:500;font-size:0.9em;">' +
                        '<span>' + escHtml(item.title || '') + '</span>' +
                        '<svg class="admin-acc-chevron" style="' + chevronStyle + '" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>' +
                    '</div>' +
                    '<div class="admin-acc-body" style="' + bodyStyle + '">' + (item.content || '') + '</div>' +
                '</div>';
            });
            return accHtml;
        },
        renderEditor: function(block) {
            var items = block.content && block.content.items ? block.content.items : [];
            var firstOpen = block.settings && typeof block.settings.first_open !== 'undefined' ? block.settings.first_open : true;
            var itemsHtml = '';
            items.forEach(function(item, i) {
                itemsHtml += buildAccordionItemRow(item, i);
            });
            return '<div id="accordion-items-list">' + itemsHtml + '</div>' +
                '<button type="button" class="btn btn-sm btn-success mt-2" id="add-accordion-item">+ Add Item</button>' +
                '<div class="form-check mt-3">' +
                    '<input type="checkbox" class="form-check-input" id="accordion-first-open"' + (firstOpen ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="accordion-first-open">First item expanded by default</label>' +
                '</div>';
        },
        initEditor: function(block) {
            initAccordionEditor(block);
        },
        collectData: function(block) {
            var items = [];
            $('#accordion-items-list .accordion-item-row').each(function() {
                items.push({
                    title: $(this).find('.acc-title').val(),
                    body: $(this).find('.acc-body').val()
                });
            });
            return {
                content: { items: items },
                settings: { first_open: $('#accordion-first-open').is(':checked') }
            };
        }
    });

    var CF_FIELDS = ['name', 'email', 'phone', 'subject', 'message'];
    var CF_DEFAULT_FIELDS = {
        name: { enabled: true, required: true },
        email: { enabled: true, required: true },
        phone: { enabled: true, required: false },
        subject: { enabled: true, required: false },
        message: { enabled: true, required: true }
    };
    var CF_LAYOUTS = [
        { key: 'stacked', label: 'Stacked' },
        { key: 'two_column', label: 'Two columns' },
        { key: 'split_info', label: 'Split + contact info' },
        { key: 'split_image', label: 'Split + image' },
        { key: 'card', label: 'Card' }
    ];

    // A small drawing of each layout for the picker: grey bars are fields,
    // the blue bar the button, dots the contact details, the hatched box a picture.
    function cfLayoutThumb(key) {
        var bar = function (w) { return '<i class="cf-t-bar" style="width:' + w + '"></i>'; };
        var btn = '<i class="cf-t-btn"></i>';
        var pair = '<span class="cf-t-row">' + bar('48%') + bar('48%') + '</span>';
        var form = {
            stacked: bar('100%') + bar('100%') + bar('100%') + '<i class="cf-t-area"></i>' + btn,
            two_column: pair + pair + '<i class="cf-t-area"></i>' + btn,
            split_info: '<span class="cf-t-split"><span class="cf-t-side"><i class="cf-t-head"></i>' +
                '<i class="cf-t-dot"></i><i class="cf-t-dot"></i><i class="cf-t-dot"></i></span>' +
                '<span class="cf-t-side">' + bar('100%') + bar('100%') + '<i class="cf-t-area"></i>' + btn + '</span></span>',
            split_image: '<span class="cf-t-split"><span class="cf-t-side cf-t-img"></span>' +
                '<span class="cf-t-side">' + bar('100%') + bar('100%') + '<i class="cf-t-area"></i>' + btn + '</span></span>',
            card: '<span class="cf-t-panel">' + pair + '<i class="cf-t-area"></i><i class="cf-t-btn" style="width:100%"></i></span>'
        };
        return '<span class="cf-t cf-t-' + key + '">' + form[key] + '</span>';
    }

    PageEditor.registerBlockType('contact_form', {
        icon: 'fa-envelope',
        label: 'Contact Form',
        defaults: {
            content: { title: '', intro: '', info_address: '', info_phone: '', info_email: '', info_hours: '', image: '', image_alt: '' },
            settings: {
                fields: $.extend(true, {}, CF_DEFAULT_FIELDS),
                submit_label: 'Send Message',
                success_message: 'Thank you for your message!',
                layout: 'stacked',
                aside_position: 'left'
            }
        },
        renderPreview: function(block) {
            // The fields live in settings. This read content.fields, which
            // nothing writes, so a field switched off still showed here.
            var settings = block.settings || {};
            var content = block.content || {};
            var fields = settings.fields || CF_DEFAULT_FIELDS;
            var layout = settings.layout || 'stacked';
            var label = (CF_LAYOUTS.filter(function (l) { return l.key === layout; })[0] || CF_LAYOUTS[0]).label;
            var on = CF_FIELDS.filter(function (f) { return fields[f] && fields[f].enabled; });
            return '<div style="display:flex;gap:12px;align-items:center;font-size:.85em;">' +
                '<div class="cf-layout-option is-static">' + cfLayoutThumb(layout) + '</div>' +
                '<div style="min-width:0;">' +
                    (content.title ? '<div style="font-weight:600;">' + escHtml(content.title) + '</div>' : '') +
                    '<div class="text-muted">' + escHtml(label) + ' · ' +
                        escHtml(on.map(function (f) { return f.charAt(0).toUpperCase() + f.slice(1); }).join(', ') || 'No fields') +
                    '</div>' +
                '</div></div>';
        },
        renderEditor: function(block) {
            var settings = block.settings || {};
            var content = block.content || {};
            var fields = settings.fields || CF_DEFAULT_FIELDS;
            var layout = settings.layout || 'stacked';
            var aside = settings.aside_position === 'right' ? 'right' : 'left';
            var submitLabel = settings.submit_label || 'Send Message';
            var successMessage = settings.success_message || 'Thank you for your message!';
            var input = function (id, label, value, placeholder) {
                return '<div class="form-group"><label for="' + id + '">' + label + '</label>' +
                    '<input type="text" class="form-control" id="' + id + '" value="' + escHtml(value || '') + '"' +
                    (placeholder ? ' placeholder="' + escHtml(placeholder) + '"' : '') + '></div>';
            };

            var picker = '<div class="form-group"><label>Layout</label><div class="cf-layout-picker">' +
                CF_LAYOUTS.map(function (l) {
                    return '<button type="button" class="cf-layout-option' + (l.key === layout ? ' active' : '') + '" data-layout="' + l.key + '">' +
                        cfLayoutThumb(l.key) + '<span class="cf-layout-label">' + escHtml(l.label) + '</span></button>';
                }).join('') +
                '</div><input type="hidden" id="cf-layout" value="' + escHtml(layout) + '"></div>';

            var tableRows = CF_FIELDS.map(function(f) {
                var fd = fields[f] || { enabled: false, required: false };
                return '<tr><td>' + f.charAt(0).toUpperCase() + f.slice(1) + '</td>' +
                    '<td><input type="checkbox" class="cf-enabled" data-field="' + f + '"' + (fd.enabled ? ' checked' : '') + '></td>' +
                    '<td><input type="checkbox" class="cf-required" data-field="' + f + '"' + (fd.required ? ' checked' : '') + '></td></tr>';
            }).join('');

            var image = content.image || '';

            return picker +
                '<div class="alert alert-warning py-2 px-3 cf-empty-note" hidden style="font-size:.85rem;"></div>' +
                input('cf-title', 'Title', content.title, 'Get in touch') +
                '<div class="form-group"><label for="cf-intro">Intro</label>' +
                    '<textarea class="form-control" id="cf-intro" rows="2" placeholder="We usually reply within a day.">' + escHtml(content.intro || '') + '</textarea></div>' +

                '<div class="cf-only" data-for="split_info split_image">' +
                    '<div class="form-group"><label for="cf-aside">Put the ' +
                        '<span class="cf-only" data-for="split_info">contact details</span><span class="cf-only" data-for="split_image">picture</span> on the</label>' +
                    '<select class="form-control" id="cf-aside">' +
                        '<option value="left"' + (aside === 'left' ? ' selected' : '') + '>Left</option>' +
                        '<option value="right"' + (aside === 'right' ? ' selected' : '') + '>Right</option>' +
                    '</select></div>' +
                '</div>' +

                '<div class="cf-only cf-group" data-for="split_info">' +
                    '<div class="cf-group-title">Contact details <small class="text-muted">— shown beside the form; leave any empty to hide it</small></div>' +
                    '<div class="form-group"><label for="cf-address">Address</label>' +
                        '<textarea class="form-control" id="cf-address" rows="2">' + escHtml(content.info_address || '') + '</textarea></div>' +
                    '<div class="form-row">' +
                        '<div class="col-sm-6">' + input('cf-phone', 'Phone', content.info_phone) + '</div>' +
                        '<div class="col-sm-6">' + input('cf-email', 'Email', content.info_email) + '</div>' +
                    '</div>' +
                    '<div class="form-group"><label for="cf-hours">Opening hours</label>' +
                        '<textarea class="form-control" id="cf-hours" rows="2" placeholder="Mon–Fri 9:00–18:00">' + escHtml(content.info_hours || '') + '</textarea></div>' +
                '</div>' +

                '<div class="cf-only cf-group" data-for="split_image">' +
                    '<div class="cf-group-title">Picture</div>' +
                    '<div class="d-flex align-items-start" style="gap:12px;">' +
                        '<img id="cf-image-thumb" src="' + escHtml(image) + '" alt=""' + (image ? '' : ' hidden') +
                            ' style="width:96px;height:72px;object-fit:cover;border-radius:4px;background:#f1f3f5;">' +
                        '<div style="flex:1;min-width:0;">' +
                            '<div class="input-group input-group-sm mb-1">' +
                                '<input type="text" class="form-control" id="cf-image" value="' + escHtml(image) + '" placeholder="Image URL">' +
                                '<div class="input-group-append"><button type="button" class="btn btn-outline-info" id="cf-image-browse"><i class="fas fa-images"></i> Browse</button></div>' +
                            '</div>' +
                            '<input type="text" class="form-control form-control-sm" id="cf-image-alt" value="' + escHtml(content.image_alt || '') + '" placeholder="Alt text">' +
                        '</div>' +
                    '</div>' +
                '</div>' +

                '<table class="table table-sm mt-3"><thead><tr><th>Field</th><th>Enabled</th><th>Required</th></tr></thead><tbody>' + tableRows + '</tbody></table>' +
                '<div class="form-group"><label>Submit Button Label</label><input type="text" class="form-control" id="cf-submit-label" value="' + escHtml(submitLabel) + '"></div>' +
                '<div class="form-group"><label>Success Message</label><input type="text" class="form-control" id="cf-success-msg" value="' + escHtml(successMessage) + '"></div>';
        },
        initEditor: function(block) {
            // Each section is shown only for the layouts that use it, so the
            // form asks for a picture only when there is somewhere to put one.
            function showFor(layout) {
                $('#block-edit-content .cf-only').each(function () {
                    var wanted = (this.getAttribute('data-for') || '').split(' ');
                    this.hidden = wanted.indexOf(layout) === -1;
                });
                noteWhatIsMissing();
            }

            // A split draws its layout whether or not anything is beside the
            // form, so an empty side is said here rather than left to be found
            // on the live page as half a page of nothing.
            function noteWhatIsMissing() {
                var layout = $('#cf-layout').val();
                var filled = function (sel) { return $.trim($(sel).val() || '') !== ''; };
                var msg = '';
                if (layout === 'split_info' && !['#cf-title', '#cf-intro', '#cf-address', '#cf-phone', '#cf-email', '#cf-hours'].some(filled)) {
                    msg = 'Nothing to show beside the form yet — add a title or some contact details below, or that side stays empty.';
                } else if (layout === 'split_image' && !filled('#cf-image')) {
                    msg = 'No picture yet — choose one below, or that side stays empty.';
                }
                $('#block-edit-content .cf-empty-note').text(msg).prop('hidden', !msg);
            }
            showFor($('#cf-layout').val());
            $(document).off('input.cfNote').on('input.cfNote', '#block-edit-content input, #block-edit-content textarea', noteWhatIsMissing);

            $(document).off('click.cfEditor').on('click.cfEditor', '.cf-layout-picker .cf-layout-option', function () {
                var layout = $(this).data('layout');
                $('.cf-layout-picker .cf-layout-option').removeClass('active');
                $(this).addClass('active');
                $('#cf-layout').val(layout);
                _blockEditTouched = true;
                showFor(layout);
            });

            $(document).off('click.cfImage').on('click.cfImage', '#cf-image-browse', function () {
                openMediaBrowser(function (media) {
                    $('#cf-image').val(media.url);
                    $('#cf-image-thumb').attr('src', media.url).prop('hidden', false);
                    noteWhatIsMissing();
                    if (media.alt && !$('#cf-image-alt').val()) $('#cf-image-alt').val(media.alt);
                });
            });
            $(document).off('input.cfImage').on('input.cfImage', '#cf-image', function () {
                var url = $(this).val().trim();
                $('#cf-image-thumb').attr('src', url).prop('hidden', !url);
            });
        },
        collectData: function(block) {
            var fields = {};
            CF_FIELDS.forEach(function(f) {
                fields[f] = {
                    enabled: $('.cf-enabled[data-field="' + f + '"]').is(':checked'),
                    required: $('.cf-required[data-field="' + f + '"]').is(':checked')
                };
            });
            return {
                content: $.extend({}, block.content, {
                    title: $('#cf-title').val(),
                    intro: $('#cf-intro').val(),
                    info_address: $('#cf-address').val(),
                    info_phone: $('#cf-phone').val(),
                    info_email: $('#cf-email').val(),
                    info_hours: $('#cf-hours').val(),
                    image: $('#cf-image').val(),
                    image_alt: $('#cf-image-alt').val()
                }),
                settings: $.extend({}, block.settings, {
                    fields: fields,
                    submit_label: $('#cf-submit-label').val(),
                    success_message: $('#cf-success-msg').val(),
                    layout: $('#cf-layout').val() || 'stacked',
                    aside_position: $('#cf-aside').val() === 'right' ? 'right' : 'left'
                })
            };
        }
    });

    PageEditor.registerBlockType('carousel', {
        icon: 'fa-images',
        label: 'Carousel Slider',
        defaults: { content: { slides: [] }, settings: { effect: 'slide', per_view: 1, ratio: 'auto', text_position: 'center', autoplay: true, interval: 5000, show_arrows: true, show_dots: true } },
        renderPreview: function(block) {
            var slides = block.content && block.content.slides ? block.content.slides : [];
            if (!slides.length) return '<em class="text-muted">No slides added</em>';
            var stripHtml = '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">';
            slides.forEach(function(slide) {
                if (slide.image_url) {
                    stripHtml += '<img src="' + escHtml(slide.image_url) + '" style="height:80px;border-radius:4px;object-fit:cover;">';
                } else {
                    stripHtml += '<div style="height:80px;width:80px;background:#e9ecef;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:0.75em;color:#6c757d;">No image</div>';
                }
            });
            stripHtml += '</div><div style="font-size:0.85em;color:#555;margin-top:4px;">' + slides.length + ' slide' + (slides.length !== 1 ? 's' : '') + '</div>';
            return stripHtml;
        },
        renderEditor: function(block) {
            var slides = block.content && block.content.slides ? block.content.slides : [];
            var settings = block.settings || {};
            var autoplay = typeof settings.autoplay !== 'undefined' ? settings.autoplay : true;
            var interval = typeof settings.interval !== 'undefined' ? settings.interval : 5000;
            var showArrows = typeof settings.show_arrows !== 'undefined' ? settings.show_arrows : true;
            var showDots = typeof settings.show_dots !== 'undefined' ? settings.show_dots : true;
            var perView = parseInt(settings.per_view, 10) || 1;
            var effect = settings.effect === 'fade' ? 'fade' : 'slide';
            var ratio = settings.ratio || 'auto';
            var position = settings.text_position || 'center';
            var slidesHtml = '';
            slides.forEach(function(slide, i) {
                slidesHtml += buildCarouselSlideRow(slide, i);
            });
            return '<div id="carousel-slides-list">' + slidesHtml + '</div>' +
                '<div class="mt-2" style="display:flex;gap:8px;">' +
                '<button type="button" class="btn btn-sm btn-success" id="add-carousel-slide"><i class="fas fa-plus mr-1"></i> Add Slide</button>' +
                '<button type="button" class="btn btn-sm btn-outline-info" id="bulk-add-carousel"><i class="fas fa-images mr-1"></i> Bulk Add from Library</button>' +
                '</div>' +
                '<hr>' +
                '<div class="vc-section-title">Start from an example</div>' +
                '<div class="vela-tiles vela-tiles--3 mb-3">' +
                    Object.keys(CAROUSEL_PRESETS).map(function (key) {
                        var pr = CAROUSEL_PRESETS[key];
                        return '<button type="button" class="vela-tile carousel-preset" data-preset="' + key + '">' +
                            carouselDrawing(pr.settings) +
                            '<span class="vela-tile-label"><strong>' + pr.label + '</strong><small>' + pr.hint + '</small></span></button>';
                    }).join('') +
                '</div>' +

                '<div class="vc-section-title">How it will look</div>' +
                '<div id="carousel-live-preview" class="vc-preview"></div>' +

                '<input type="hidden" id="carousel-per-view" value="' + perView + '">' +
                '<input type="hidden" id="carousel-effect" value="' + effect + '">' +
                '<input type="hidden" id="carousel-ratio" value="' + escHtml(ratio) + '">' +
                '<input type="hidden" id="carousel-text-position" value="' + escHtml(position) + '">' +

                '<div class="vc-section-title">Slides at a time</div>' +
                carouselTiles('carousel-per-view', perView, [1, 2, 3, 4].map(function (n) {
                    return { value: n, label: n === 1 ? '1 · big picture' : n + ' · like cards', art: carouselDrawing({ per_view: n, ratio: n === 1 ? '16:9' : '4:5', words: n === 1 }) };
                })) +

                '<div class="vc-section-title">Picture shape <small>— every picture is cropped to it, so the page does not jump</small></div>' +
                carouselTiles('carousel-ratio', ratio, [
                    ['auto', 'As uploaded'], ['21:9', 'Banner'], ['16:9', 'Wide'], ['3:2', 'Photo'], ['4:3', 'Classic'], ['1:1', 'Square'], ['4:5', 'Portrait']
                ].map(function (r) {
                    return { value: r[0], label: r[1] + (r[0] === 'auto' ? '' : ' ' + r[0]), art: '<span class="vc-shape"><i style="aspect-ratio:' + (r[0] === 'auto' ? '3 / 2' : r[0].replace(':', ' / ')) + (r[0] === 'auto' ? ';border-style:dashed' : '') + '"></i></span>' };
                }), 'vela-tiles--7') +

                '<div id="carousel-text-position-group">' +
                    '<div class="vc-section-title">Where the words sit on the picture <small>— for slides with a heading, text or button</small></div>' +
                    carouselTiles('carousel-text-position', position, [['center', 'Middle'], ['left', 'Left'], ['bottom-left', 'Bottom left']].map(function (p) {
                        return { value: p[0], label: p[1], art: carouselDrawing({ per_view: 1, ratio: '16:9', words: true, text_position: p[0] }) };
                    })) +
                '</div>' +

                '<div class="vc-section-title">Moving to the next slide</div>' +
                carouselTiles('carousel-effect', effect, [
                    { value: 'slide', label: 'Slide across', art: '<span class="vc-motion"><i></i><i></i><b>&rarr;</b></span>' },
                    { value: 'fade', label: 'Fade into the next', art: '<span class="vc-motion vc-motion--fade"><i></i><i></i></span>' }
                ]) +
                '<small class="form-text text-muted mb-2" id="carousel-effect-note" hidden>Fade needs one slide at a time.</small>' +

                '<div class="form-check">' +
                    '<input type="checkbox" class="form-check-input" id="carousel-autoplay"' + (autoplay ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="carousel-autoplay">Play by itself <small class="text-muted">— pauses while someone points at it</small></label>' +
                '</div>' +
                '<div class="form-group mt-2" id="carousel-interval-group"><label for="carousel-interval">Seconds per slide</label>' +
                    '<input type="number" class="form-control form-control-sm" id="carousel-interval" value="' + escHtml(String(Math.round(interval / 100) / 10)) + '" min="1.5" step="0.5" style="max-width:120px;">' +
                '</div>' +
                '<div class="form-check">' +
                    '<input type="checkbox" class="form-check-input" id="carousel-arrows"' + (showArrows ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="carousel-arrows">Show Arrows</label>' +
                '</div>' +
                '<div class="form-check mt-1">' +
                    '<input type="checkbox" class="form-check-input" id="carousel-dots"' + (showDots ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="carousel-dots">Show Dots</label>' +
                '</div>';
        },
        initEditor: function(block) {
            initCarouselEditor(block);
        },
        collectData: function(block) {
            var slides = [];
            $('#carousel-slides-list .carousel-slide-row').each(function() {
                var $r = $(this);
                slides.push({
                    image_url: $r.find('.slide-image').val(),
                    heading: $r.find('.slide-heading').val(),
                    text: $r.find('.slide-text').val(),
                    button_label: $r.find('.slide-button-label').val(),
                    button_url: $r.find('.slide-button-url').val(),
                    caption: $r.find('.slide-caption').val(),
                    link: $r.find('.slide-link').val()
                });
            });
            var perView = parseInt($('#carousel-per-view').val(), 10) || 1;
            // Typed in seconds, kept in milliseconds as it always was.
            var seconds = parseFloat($('#carousel-interval').val());
            return {
                content: { slides: slides },
                settings: $.extend({}, block.settings, {
                    per_view: perView,
                    effect: perView > 1 ? 'slide' : ($('#carousel-effect').val() || 'slide'),
                    ratio: $('#carousel-ratio').val() || 'auto',
                    text_position: $('#carousel-text-position').val() || 'center',
                    autoplay: $('#carousel-autoplay').is(':checked'),
                    interval: seconds > 0 ? Math.max(1500, Math.round(seconds * 1000)) : 5000,
                    show_arrows: $('#carousel-arrows').is(':checked'),
                    show_dots: $('#carousel-dots').is(':checked')
                })
            };
        }
    });

    PageEditor.registerBlockType('gallery', {
        icon: 'fa-th',
        label: 'Image Gallery',
        defaults: { content: { images: [] }, settings: { layout: 'grid', ratio: '1:1', focus: 'center', columns: 3, gap: 10, lightbox: true } },
        renderPreview: function(block) {
            var images = block.content && block.content.images ? block.content.images : [];
            if (!images.length) return '<em class="text-muted">No images added</em>';
            var cols = block.settings && block.settings.columns ? block.settings.columns : 3;
            var gridHtml = '<div style="display:grid;grid-template-columns:repeat(' + cols + ',1fr);gap:4px;">';
            images.forEach(function(img) {
                if (img.url) {
                    gridHtml += '<img src="' + escHtml(img.url) + '" style="height:60px;object-fit:cover;border-radius:3px;">';
                } else {
                    gridHtml += '<div style="height:60px;background:#e9ecef;border-radius:3px;display:flex;align-items:center;justify-content:center;font-size:0.7em;color:#6c757d;">No image</div>';
                }
            });
            gridHtml += '</div><div style="font-size:0.85em;color:#555;margin-top:4px;">' + images.length + ' image' + (images.length !== 1 ? 's' : '') + '</div>';
            return gridHtml;
        },
        renderEditor: function(block) {
            var images = block.content && block.content.images ? block.content.images : [];
            var settings = block.settings || {};
            var columns = typeof settings.columns !== 'undefined' ? settings.columns : 3;
            var gap = typeof settings.gap !== 'undefined' ? settings.gap : 10;
            var lightbox = typeof settings.lightbox !== 'undefined' ? settings.lightbox : true;
            var layout = ['grid', 'masonry', 'featured'].indexOf(settings.layout) > -1 ? settings.layout : 'grid';
            var ratio = settings.ratio || '1:1';
            var focus = settings.focus || 'center';
            var imagesHtml = '';
            images.forEach(function(img, i) {
                imagesHtml += buildGalleryImageRow(img, i);
            });
            var shapeArt = function (r) { return '<span class="vc-shape"><i style="aspect-ratio:' + r.replace(':', ' / ') + '"></i></span>'; };
            var focusArt = function (f) {
                return '<span class="vc-shape vg-focus"><i class="vg-focus-frame"><b style="top:' + ({ top: '8%', center: '38%', bottom: '68%' })[f] + '"></b></i></span>';
            };
            return '<div id="gallery-images-list">' + imagesHtml + '</div>' +
                '<div class="mt-2" style="display:flex;gap:8px;">' +
                '<button type="button" class="btn btn-sm btn-success" id="add-gallery-image"><i class="fas fa-plus mr-1"></i> Add Image</button>' +
                '<button type="button" class="btn btn-sm btn-outline-info" id="bulk-add-gallery"><i class="fas fa-images mr-1"></i> Bulk Add from Library</button>' +
                '</div>' +
                '<hr>' +
                '<input type="hidden" id="gallery-layout" value="' + layout + '">' +
                '<input type="hidden" id="gallery-ratio" value="' + escHtml(ratio) + '">' +
                '<input type="hidden" id="gallery-focus" value="' + escHtml(focus) + '">' +
                '<input type="hidden" id="gallery-columns" value="' + escHtml(String(columns)) + '">' +
                '<input type="hidden" id="gallery-gap" value="' + escHtml(String(gap)) + '">' +

                '<div class="vc-section-title">How it will look</div>' +
                '<div id="gallery-live-preview" class="vc-preview"></div>' +

                '<div class="vc-section-title">Layout</div>' +
                carouselTiles('gallery-layout', layout, [
                    { value: 'grid', label: 'Even grid · every picture the same shape', art: galleryDrawing('grid') },
                    { value: 'masonry', label: 'Masonry · nothing cropped', art: galleryDrawing('masonry') },
                    { value: 'featured', label: 'Featured · first picture large', art: galleryDrawing('featured') }
                ], 'vela-tiles--3', 'gallery-tile') +
                '<small class="form-text text-muted mb-2" id="gallery-masonry-note" hidden>Masonry keeps each picture\'s own shape, so there is no shape or focus to choose.</small>' +

                '<div id="gallery-crop-options">' +
                    '<div class="vc-section-title">Picture shape <small>— pictures are cropped to it</small></div>' +
                    carouselTiles('gallery-ratio', ratio, [['1:1', 'Square'], ['4:3', 'Classic 4:3'], ['3:2', 'Photo 3:2'], ['16:9', 'Wide 16:9'], ['4:5', 'Portrait 4:5'], ['2:3', 'Tall 2:3']].map(function (r) {
                        return { value: r[0], label: r[1], art: shapeArt(r[0]) };
                    }), 'vela-tiles--6', 'gallery-tile') +
                    '<div class="vc-section-title">Keep which part when cropping <small>— top keeps faces in portraits</small></div>' +
                    carouselTiles('gallery-focus', focus, [['top', 'Top'], ['center', 'Middle'], ['bottom', 'Bottom']].map(function (f) {
                        return { value: f[0], label: f[1], art: focusArt(f[0]) };
                    }), 'vela-tiles--3', 'gallery-tile') +
                '</div>' +

                '<div class="vc-section-title">Pictures across</div>' +
                carouselTiles('gallery-columns', columns, [2, 3, 4, 5, 6].map(function (n) {
                    var cells = ''; for (var i = 0; i < n; i++) cells += '<i></i>';
                    return { value: n, label: String(n), art: '<span class="vc-shape vg-cols" style="--n:' + n + '">' + cells + '</span>' };
                }), 'vela-tiles--5', 'gallery-tile') +

                '<div class="vc-section-title">Space between pictures</div>' +
                carouselTiles('gallery-gap', gap, [[0, 'None'], [4, 'Thin'], [10, 'Normal'], [20, 'Wide']].map(function (s) {
                    return { value: s[0], label: s[1], art: '<span class="vc-shape vg-gap" style="--g:' + Math.max(1, s[0] / 2) + 'px"><i></i><i></i><i></i></span>' };
                }), 'vela-tiles--4', 'gallery-tile') +

                '<div class="form-check">' +
                    '<input type="checkbox" class="form-check-input" id="gallery-lightbox"' + (lightbox ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="gallery-lightbox">Open a picture full screen when clicked <small class="text-muted">— with next and previous</small></label>' +
                '</div>';
        },
        initEditor: function(block) {
            initGalleryEditor(block);
        },
        collectData: function(block) {
            var images = [];
            $('#gallery-images-list .gallery-image-row').each(function() {
                var altText = $(this).find('.gal-alt').val();
                images.push({
                    url: $(this).find('.gal-url').val(),
                    alt: altText,
                    caption: altText
                });
            });
            // `|| 10` turned a chosen gap of 0 back into 10.
            var gap = parseInt($('#gallery-gap').val(), 10);
            return {
                content: { images: images },
                settings: $.extend({}, block.settings, {
                    layout: $('#gallery-layout').val() || 'grid',
                    ratio: $('#gallery-ratio').val() || '1:1',
                    focus: $('#gallery-focus').val() || 'center',
                    columns: parseInt($('#gallery-columns').val(), 10) || 3,
                    gap: isNaN(gap) ? 10 : gap,
                    lightbox: $('#gallery-lightbox').is(':checked')
                })
            };
        }
    });

    // Where a testimonials block keeps its list. `testimonials` is what this
    // editor used to save; a block still holding only that is read from it.
    function testimonialItems(block) {
        var c = block.content || {};
        if (Array.isArray(c.items) && c.items.length) return c.items;
        return Array.isArray(c.testimonials) ? c.testimonials : [];
    }

    PageEditor.registerBlockType('testimonials', {
        icon: 'fa-quote-right',
        label: 'Testimonials',
        defaults: { content: { items: [] }, settings: { layout: 'grid', per_view: 1, autoplay: true, interval: 6000 } },
        renderPreview: function(block) {
            var testimonials = testimonialItems(block);
            if (!testimonials.length) return '<em class="text-muted">No testimonials added</em>';
            var cardsHtml = '<div style="display:flex;flex-wrap:wrap;gap:8px;">';
            testimonials.forEach(function(t) {
                var quote = t.quote || '';
                var truncated = quote.length > 100 ? quote.substring(0, 100) + '...' : quote;
                cardsHtml += '<div style="border-left:3px solid #3b82f6;padding:8px 12px;background:#f9fafb;border-radius:4px;min-width:180px;max-width:260px;flex:1;">';
                cardsHtml += '<div style="font-style:italic;font-size:0.85em;color:#374151;margin-bottom:6px;">' + escHtml(truncated) + '</div>';
                cardsHtml += '<div style="display:flex;align-items:center;gap:6px;">';
                if (t.photo_url) {
                    cardsHtml += '<img src="' + escHtml(t.photo_url) + '" style="width:24px;height:24px;border-radius:50%;object-fit:cover;">';
                }
                cardsHtml += '<span style="font-weight:600;font-size:0.8em;">' + escHtml(t.name || '') + '</span>';
                if (t.title) cardsHtml += '<span style="font-size:0.75em;color:#6b7280;">' + escHtml(t.title) + '</span>';
                cardsHtml += '</div></div>';
            });
            cardsHtml += '</div>';
            return cardsHtml;
        },
        renderEditor: function(block) {
            var testimonials = testimonialItems(block);
            var testiHtml = '';
            testimonials.forEach(function(t, i) {
                testiHtml += buildTestimonialRow(t, i);
            });
            var settings = block.settings || {};
            // One choice drawn three ways, rather than a layout and a count to combine.
            var style = settings.layout === 'slider' ? 'slider-' + (parseInt(settings.per_view, 10) === 1 ? 1 : 3) : 'grid';
            var autoplay = settings.autoplay !== false;
            var interval = parseInt(settings.interval, 10) || 6000;
            var card = function (big) {
                return '<span class="vt-card' + (big ? ' vt-card--big' : '') + '"><i class="vt-q"></i><i class="vt-l"></i><i class="vt-l vt-l--short"></i><i class="vt-a"></i></span>';
            };
            return '<div id="testimonials-list">' + testiHtml + '</div>' +
                '<button type="button" class="btn btn-sm btn-success mt-2" id="add-testimonial">+ Add Testimonial</button>' +
                '<hr>' +
                '<input type="hidden" id="testi-style" value="' + style + '">' +
                '<div class="vc-section-title">How to show them</div>' +
                carouselTiles('testi-style', style, [
                    { value: 'grid', label: 'Cards side by side', art: '<span class="vc-d"><span class="vt-row">' + card() + card() + card() + '</span></span>' },
                    { value: 'slider-1', label: 'One quote at a time · changes by itself', art: '<span class="vc-d"><span class="vt-row vt-row--single"><b class="vt-arrow">&#8249;</b>' + card(true) + '<b class="vt-arrow">&#8250;</b></span><span class="vc-d-dots"><i class="on"></i><i></i><i></i></span></span>' },
                    { value: 'slider-3', label: 'Sliding cards · three at a time', art: '<span class="vc-d"><span class="vt-row"><b class="vt-arrow">&#8249;</b>' + card() + card() + card() + '<b class="vt-arrow">&#8250;</b></span><span class="vc-d-dots"><i class="on"></i><i></i><i></i></span></span>' }
                ], 'vela-tiles--3', 'testi-tile') +
                '<div id="testi-slider-options">' +
                    '<div class="form-check">' +
                        '<input type="checkbox" class="form-check-input" id="testi-autoplay"' + (autoplay ? ' checked' : '') + '>' +
                        '<label class="form-check-label" for="testi-autoplay">Move on by itself <small class="text-muted">— pauses while someone points at it</small></label>' +
                    '</div>' +
                    '<div class="form-group mt-2" id="testi-interval-group"><label for="testi-interval">Seconds per quote</label>' +
                        '<input type="number" class="form-control form-control-sm" id="testi-interval" value="' + (Math.round(interval / 100) / 10) + '" min="2" step="0.5" style="max-width:120px;">' +
                    '</div>' +
                    '<small class="form-text text-muted">Phones always show one at a time, and can swipe.</small>' +
                '</div>';
        },
        initEditor: function(block) {
            initTestimonialsEditor(block);
        },
        collectData: function(block) {
            var testimonials = [];
            $('#testimonials-list .testi-row').each(function() {
                testimonials.push({
                    quote: $(this).find('.testi-quote').val(),
                    name: $(this).find('.testi-name').val(),
                    title: $(this).find('.testi-title').val(),
                    photo_url: $(this).find('.testi-photo').val()
                });
            });
            // `items`, which the page reads and the registry declares. This
            // saved `testimonials`, so everything added here saved and never
            // showed; the old key goes, or a later read could take it instead.
            var content = $.extend({}, block.content, { items: testimonials });
            delete content.testimonials;
            return {
                content: content,
                settings: (function () {
                    var style = $('#testi-style').val() || 'grid';
                    var seconds = parseFloat($('#testi-interval').val());
                    return $.extend({}, block.settings, {
                        layout: style === 'grid' ? 'grid' : 'slider',
                        per_view: style === 'slider-3' ? 3 : 1,
                        autoplay: $('#testi-autoplay').is(':checked'),
                        interval: seconds > 0 ? Math.max(2000, Math.round(seconds * 1000)) : 6000
                    });
                })()
            };
        }
    });

    // A tier is a card carrying a price: a name, what it costs, what it
    // includes, and a way to act on it. Registered late in the day — the
    // block rendered on the public site from the start, but with no editor
    // its owner opened the page to "Unknown block type".
    // Features are a list of lines. A line starting with "-" is one the plan
    // does not include, drawn faded — the view has always taken
    // {text, muted} for that, and the form had no way to say it.
    function pricingFeaturesToText(features) {
        return (Array.isArray(features) ? features : []).map(function (f) {
            if (f && typeof f === 'object') return (f.muted ? '- ' : '') + (f.text || '');
            return String(f);
        }).join('\n');
    }

    function pricingTextToFeatures(text) {
        return (text || '').split('\n').map(function (line) { return line.trim(); }).filter(Boolean).map(function (line) {
            return /^-\s*/.test(line) ? { text: line.replace(/^-\s*/, ''), muted: true } : line;
        });
    }

    // Each plan is edited in the shape of the card it becomes: the small name
    // on top, the price as one line, the button, then what is included.
    // Placeholders alone used to say what a box was for, and once filled in
    // nothing did.
    function buildPricingTierRow(t) {
        var field = function (cls, label, value, placeholder, extra) {
            return '<div class="pt-field ' + (extra || '') + '"><label>' + label + '</label>' +
                '<input type="text" class="form-control form-control-sm ' + cls + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(placeholder || '') + '"></div>';
        };
        return '<div class="pt-row' + (t.featured ? ' is-featured' : '') + '">' +
            '<div class="pt-row-head">' +
                '<span class="pt-handle text-muted" title="Drag to reorder"><i class="fas fa-grip-vertical"></i></span>' +
                '<span class="pt-summary"></span>' +
                '<button type="button" class="btn btn-sm btn-light duplicate-pricing-tier" title="Duplicate this plan"><i class="far fa-copy"></i></button>' +
                '<button type="button" class="btn btn-sm btn-light remove-pricing-tier" title="Remove this plan"><i class="fas fa-times"></i></button>' +
            '</div>' +
            '<div class="pt-grid">' +
                field('pt-name', 'Plan name <small>— small, on top</small>', t.name, 'e.g. Standard') +
                field('pt-subtitle', 'Heading <small>— optional</small>', t.subtitle, 'e.g. For growing teams') +
                '<div class="pt-field pt-field--wide"><label>Short description <small>— optional</small></label>' +
                    '<textarea class="form-control form-control-sm pt-desc" rows="2" placeholder="e.g. Everything a small shop needs.">' + escHtml(t.description || '') + '</textarea></div>' +
                '<div class="pt-field pt-field--wide"><label>Price</label>' +
                    '<div class="pt-price-line">' +
                        '<input type="text" class="form-control form-control-sm pt-currency" value="' + escHtml(t.price_currency || '') + '" placeholder="฿" title="Currency">' +
                        '<input type="text" class="form-control form-control-sm pt-price" value="' + escHtml(t.price || '') + '" placeholder="1,500" title="Amount">' +
                        '<input type="text" class="form-control form-control-sm pt-period" value="' + escHtml(t.period || '') + '" placeholder="/ month" title="Per">' +
                    '</div>' +
                    '<small class="text-muted">currency · amount · per (month, visit, year…)</small></div>' +
                '<div class="pt-field pt-field--wide"><label>Yearly price <small>— optional; shown when the page\'s Yearly button is pressed</small></label>' +
                    '<div class="pt-price-line">' +
                        '<input type="text" class="form-control form-control-sm pt-price-yearly" value="' + escHtml(t.price_yearly || '') + '" placeholder="1,200" title="Amount">' +
                        '<input type="text" class="form-control form-control-sm pt-period-yearly" value="' + escHtml(t.period_yearly || '') + '" placeholder="/ mo, billed yearly" title="Per">' +
                        '<input type="text" class="form-control form-control-sm pt-price-note-yearly" value="' + escHtml(t.price_note_yearly || '') + '" placeholder="Under the price" title="Under the price">' +
                    '</div></div>' +
                field('pt-price-note', 'Under the price <small>— optional</small>', t.price_note, 'e.g. Billed yearly', 'pt-field--wide') +
                field('pt-cta-text', 'Button text', t.cta_text, 'e.g. Get started') +
                field('pt-cta-url vela-link-input', 'Button link', t.cta_url, 'e.g. /contact-us') +
                field('pt-features-cap', 'Above the list <small>— optional</small>', t.features_cap, 'e.g. Everything in Basic, plus', 'pt-field--wide') +
                '<div class="pt-field pt-field--wide"><label>What is included <small>— one per line; start a line with <code>-</code> for something not included</small></label>' +
                    '<textarea class="form-control form-control-sm pt-features" rows="4" placeholder="Same-day callout&#10;90-day warranty&#10;- Weekend visits">' + escHtml(pricingFeaturesToText(t.features)) + '</textarea></div>' +
                '<div class="pt-field pt-field--wide pt-featured-line">' +
                    '<label class="mb-0" style="cursor:pointer;"><input type="checkbox" class="pt-featured"' + (t.featured ? ' checked' : '') + '> Highlight this plan <small>— dark card with a badge</small></label>' +
                    '<input type="text" class="form-control form-control-sm pt-badge" value="' + escHtml(t.badge || '') + '" placeholder="Badge text, e.g. Most popular"' + (t.featured ? '' : ' hidden') + '>' +
                '</div>' +
            '</div>' +
        '</div>';
    }

    function readPricingTier($r) {
        return {
            name: $r.find('.pt-name').val(),
            subtitle: $r.find('.pt-subtitle').val(),
            description: $r.find('.pt-desc').val(),
            price: $r.find('.pt-price').val(),
            price_currency: $r.find('.pt-currency').val(),
            period: $r.find('.pt-period').val(),
            price_note: $r.find('.pt-price-note').val(),
            price_yearly: $r.find('.pt-price-yearly').val(),
            period_yearly: $r.find('.pt-period-yearly').val(),
            price_note_yearly: $r.find('.pt-price-note-yearly').val(),
            features_cap: $r.find('.pt-features-cap').val(),
            features: pricingTextToFeatures($r.find('.pt-features').val()),
            cta_text: $r.find('.pt-cta-text').val(),
            cta_url: $r.find('.pt-cta-url').val(),
            featured: $r.find('.pt-featured').is(':checked'),
            badge: $r.find('.pt-badge').val()
        };
    }

    // The same card the page draws, small: name, heading, price, button, list.
    // What a stored colour paints and what ink goes on it, for the preview:
    // the same judgement DesignTokens::inkFor makes on the page.
    function pricingInk(hex) {
        var m = /^#([0-9a-f]{6})$/i.exec(hex || '');
        if (!m) return null;
        var lin = function (c) { c = parseInt(c, 16) / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
        var l = 0.2126 * lin(m[1].substr(0, 2)) + 0.7152 * lin(m[1].substr(2, 2)) + 0.0722 * lin(m[1].substr(4, 2));
        return l > 0.179 ? '#111827' : '#ffffff';
    }

    function pricingLook() {
        var paint = function (id) {
            var v = $('#' + id + '-text').val() || '';
            if (!v) return null;
            var hex = swatchValue(v, '');
            if (!hex) return null;
            // A palette colour carries its own pair on the page; the preview
            // can only show the default theme's, which is what the swatch is.
            var pairs = { 'token:accent': 'token:accent-ink', 'token:band': 'token:band-ink' };
            var ink = pairs[v] ? swatchValue(pairs[v], '#ffffff') : (v.indexOf('token:') === 0 ? swatchValue('token:ink', '#111827') : pricingInk(hex));
            return { bg: hex, ink: ink || '#111827' };
        };
        return {
            style: $('#pricing-card-style').val() || 'clean',
            card: paint('pricing-card-color'),
            button: paint('pricing-button-color'),
            featured: paint('pricing-featured-color')
        };
    }

    function pricingCardHtml(t, look) {
        look = look || {};
        var ground = t.featured ? look.featured : look.card;
        var tick = look.button ? '--pp-tick:' + look.button.bg + ';' : '';
        var cardStyle = (ground || tick) ? ' style="' + tick + (ground ? 'background:' + ground.bg + ';color:' + ground.ink + ';border-color:transparent' : '') + '"' : '';
        var btn = look.button || (t.featured ? (look.featured ? { bg: look.featured.ink, ink: look.featured.bg } : null) : null);
        var btnStyle = btn ? ' style="background:' + btn.bg + ';color:' + btn.ink + '"' : '';
        var badgeStyle = look.button ? ' style="background:' + look.button.bg + ';color:' + look.button.ink + '"' : '';
        var features = (t.features || []).map(function (f) {
            var muted = f && typeof f === 'object' && f.muted;
            return '<li' + (muted ? ' class="is-muted"' : '') + '>' + escHtml(f && typeof f === 'object' ? f.text : f) + '</li>';
        }).join('');
        return '<div class="pp-card' + (t.featured ? ' is-featured' : '') + '"' + cardStyle + '>' +
            (t.featured ? '<span class="pp-badge"' + badgeStyle + '>' + escHtml(t.badge || 'Most popular') + '</span>' : '') +
            (t.name ? '<div class="pp-name">' + escHtml(t.name) + '</div>' : '') +
            (t.subtitle ? '<div class="pp-head">' + escHtml(t.subtitle) + '</div>' : '') +
            (t.description ? '<div class="pp-desc">' + escHtml(t.description) + '</div>' : '') +
            (t.price ? '<div class="pp-price"><span class="pp-cur">' + escHtml(t.price_currency || '') + '</span>' + escHtml(t.price) +
                (t.period ? ' <span class="pp-per">' + escHtml(t.period) + '</span>' : '') + '</div>' : '') +
            (t.price_note ? '<div class="pp-note">' + escHtml(t.price_note) + '</div>' : '') +
            '<span class="pp-cta"' + btnStyle + '>' + escHtml(t.cta_text || 'Get started') + '</span>' +
            (t.features_cap ? '<div class="pp-cap">' + escHtml(t.features_cap) + '</div>' : '') +
            (features ? '<ul class="pp-list">' + features + '</ul>' : '') +
        '</div>';
    }

    function drawPricingPreview() {
        var box = document.getElementById('pricing-live-preview');
        if (!box) return;
        var tiers = $('#pricing-tiers-list .pt-row').map(function () { return readPricingTier($(this)); }).get();
        var cols = parseInt($('#pricing-tiers-columns').val(), 10) || 3;
        var look = pricingLook();

        $('#pricing-tiers-list .pt-row').each(function (i) {
            var t = tiers[i];
            var price = t.price ? ' · ' + (t.price_currency || '') + t.price + (t.period ? ' ' + t.period : '') : '';
            $(this).find('.pt-summary').html('<strong>' + escHtml(t.name || 'Plan ' + (i + 1)) + '</strong>' + escHtml(price) +
                (t.featured ? ' <span class="badge badge-info">highlighted</span>' : ''));
            $(this).toggleClass('is-featured', t.featured);
        });

        // Choosing "4 across" makes room for four; it does not make a fourth.
        var missing = tiers.length && tiers.length < cols;
        $('#pricing-columns-note').prop('hidden', !missing).text(missing
            ? 'You have ' + tiers.length + ' plan' + (tiers.length === 1 ? '' : 's') + ', so ' + tiers.length + ' show across. Add ' +
              (cols - tiers.length === 1 ? 'one more plan' : (cols - tiers.length) + ' more plans') + ' below to fill ' + cols + ' across.'
            : '');

        box.innerHTML = tiers.length
            ? '<div class="pp-grid pp-grid--' + look.style + '" style="--cols:' + Math.min(cols, tiers.length) + '">' + tiers.map(function (t) { return pricingCardHtml(t, look); }).join('') + '</div>' +
              '<div class="vc-p-foot">' + tiers.length + ' plan' + (tiers.length === 1 ? '' : 's') + ' · up to ' + cols + ' in a row on a wide screen, two on a tablet, one on a phone</div>'
            : '<div class="vc-preview-empty">No plans yet — add one, or start from the example.</div>';
    }

    // A colour for one part of a block: empty follows the theme, a chip is a
    // theme colour (and keeps following it), the picker an exact colour.
    // `kind` names the classes its handlers are bound by, per block.
    function colourField(id, label, value, kind) {
        value = value || '';
        return '<div class="form-group mb-2"><label class="mb-1" style="font-size:12px;font-weight:600;">' + label + '</label>' +
            '<div class="input-group input-group-sm">' +
                '<input type="color" class="form-control form-control-color ' + kind + '-colour-pick" id="' + id + '" data-empty="#ffffff" value="' + escHtml(swatchValue(value, '#ffffff')) + '" style="width:48px;padding:2px;">' +
                '<input type="text" class="form-control ' + kind + '-colour-text" id="' + id + '-text" value="' + escHtml(value) + '" placeholder="From the theme">' +
                '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary ' + kind + '-colour-clear" data-target="' + id + '" title="Back to the theme">Theme</button></div>' +
            '</div>' +
            paletteStrip(id + '-text', 'bg', value) +
        '</div>';
    }

    function bindColourFields(kind, changed) {
        var ns = '.' + kind + 'Colour';
        $(document).off('input' + ns).on('input' + ns, '.' + kind + '-colour-pick', function () {
            $('#' + this.id + '-text').val(this.value);
            $(this).closest('.form-group').find('.vela-token-chip').removeClass('is-on');
            changed();
        });
        $(document).off('input' + ns + 'Text change' + ns + 'Text').on('input' + ns + 'Text change' + ns + 'Text', '.' + kind + '-colour-text', changed);
        $(document).off('click' + ns + 'Clear').on('click' + ns + 'Clear', '.' + kind + '-colour-clear', function () {
            var id = $(this).data('target');
            $('#' + id + '-text').val('');
            $('#' + id).val('#ffffff');
            $(this).closest('.form-group').find('.vela-token-chip').removeClass('is-on');
            changed();
        });
    }

    var PRICING_EXAMPLE = [
        { name: 'Basic', description: 'For a quick job.', price_currency: '฿', price: '990', period: '/ visit', cta_text: 'Book', cta_url: '/contact-us',
          features: ['Same-day callout', '30-day warranty', { text: 'Weekend visits', muted: true }] },
        { name: 'Standard', subtitle: 'Most chosen', description: 'Repairs with parts included.', price_currency: '฿', price: '1,500', period: '/ visit', cta_text: 'Book', cta_url: '/contact-us',
          features_cap: 'Everything in Basic, plus', features: ['Parts included', '90-day warranty', 'Weekend visits'], featured: true, badge: 'Most popular' },
        { name: 'Premium', description: 'Ongoing care for a business.', price_currency: '฿', price: '4,900', period: '/ month', price_note: 'Billed yearly', cta_text: 'Talk to us', cta_url: '/contact-us',
          features_cap: 'Everything in Standard, plus', features: ['Priority callout', '1-year warranty', 'Monthly check-up'] }
    ];

    PageEditor.registerBlockType('pricing_tiers', {
        icon: 'fa-tags',
        label: 'Pricing Tiers',
        defaults: { content: { tiers: [] }, settings: { columns: 3, card_style: 'clean', card_color: '', button_color: '', featured_color: '' } },
        renderPreview: function(block) {
            var tiers = block.content && block.content.tiers ? block.content.tiers : [];
            if (!tiers.length) return '<em class="text-muted">No tiers added</em>';
            var cols = block.settings && block.settings.columns ? block.settings.columns : 3;
            return '<div class="pp-grid pp-grid--mini pp-grid--' + escHtml((block.settings && block.settings.card_style) || 'clean') + '" style="--cols:' + Math.min(cols, tiers.length) + '">' +
                tiers.map(function (t) { return pricingCardHtml(t); }).join('') + '</div>';
        },
        renderEditor: function(block) {
            var tiers = block.content && block.content.tiers ? block.content.tiers : [];
            var cols = block.settings && block.settings.columns ? parseInt(block.settings.columns, 10) : 3;
            var settings = block.settings || {};
            var cardStyle = ['clean', 'soft', 'outline'].indexOf(settings.card_style) > -1 ? settings.card_style : 'clean';
            var rowsHtml = '';
            tiers.forEach(function(t) { rowsHtml += buildPricingTierRow(t); });
            var colsArt = function (n) { var c = ''; for (var i = 0; i < n; i++) c += '<i></i>'; return '<span class="vc-shape vg-cols" style="--n:' + n + '">' + c + '</span>'; };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="pricing-live-preview" class="vc-preview"></div>' +
                '<input type="hidden" id="pricing-tiers-columns" value="' + cols + '">' +
                '<div class="vc-section-title">Cards in a row <small>— how many sit side by side; add or remove plans below</small></div>' +
                carouselTiles('pricing-tiers-columns', cols, [2, 3, 4].map(function (n) {
                    return { value: n, label: n + ' across', art: colsArt(n) };
                }), 'vela-tiles--3', 'pricing-tile') +
                '<div class="alert alert-info py-1 px-2 mb-2" id="pricing-columns-note" hidden style="font-size:.85rem;"></div>' +
                '<div class="vc-section-title">Card style</div>' +
                '<input type="hidden" id="pricing-card-style" value="' + escHtml(cardStyle) + '">' +
                carouselTiles('pricing-card-style', cardStyle, [
                    { value: 'clean', label: 'Clean · card with a thin edge', art: '<span class="vc-shape pp-style pp-style--clean"><i></i><i class="hl"></i><i></i></span>' },
                    { value: 'soft', label: 'Soft · tinted, no edge', art: '<span class="vc-shape pp-style pp-style--soft"><i></i><i class="hl"></i><i></i></span>' },
                    { value: 'outline', label: 'Outline · see-through, bold edge', art: '<span class="vc-shape pp-style pp-style--outline"><i></i><i class="hl"></i><i></i></span>' }
                ], 'vela-tiles--3', 'pricing-tile') +
                '<details class="pricing-colours mb-3"' + (settings.card_color || settings.button_color || settings.featured_color ? ' open' : '') + '>' +
                    '<summary class="vc-section-title" style="cursor:pointer;display:list-item;">Colours <small>— every one follows the theme until you pick one; the text on it is chosen for you so it stays readable</small></summary>' +
                    colourField('pricing-card-color', 'Cards', settings.card_color, 'pricing') +
                    colourField('pricing-button-color', 'Buttons, badge and ticks', settings.button_color, 'pricing') +
                    colourField('pricing-featured-color', 'Highlighted plan', settings.featured_color, 'pricing') +
                '</details>' +
                '<div class="vc-section-title">Plans <small>— drag <i class="fas fa-grip-vertical"></i> to change the order</small></div>' +
                '<div id="pricing-tiers-list">' + rowsHtml + '</div>' +
                '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;">' +
                    '<button type="button" class="btn btn-sm btn-success" id="add-pricing-tier"><i class="fas fa-plus mr-1"></i> Add plan</button>' +
                    '<button type="button" class="btn btn-sm btn-outline-info" id="pricing-example"' + (tiers.length ? ' hidden' : '') + '><i class="fas fa-magic mr-1"></i> Start from an example (3 plans)</button>' +
                '</div>';
        },
        initEditor: function(block) {
            var $list = $('#pricing-tiers-list');
            var changed = function () { _blockEditTouched = true; drawPricingPreview(); $('#pricing-example').prop('hidden', $list.find('.pt-row').length > 0); };

            $(document).off('click', '#add-pricing-tier').on('click', '#add-pricing-tier', function() {
                var $row = $(buildPricingTierRow({ features: [] })).appendTo($list);
                $row.find('.pt-name').trigger('focus');
                changed();
            });
            $(document).off('click', '#pricing-example').on('click', '#pricing-example', function() {
                PRICING_EXAMPLE.forEach(function (t) { $list.append(buildPricingTierRow(t)); });
                changed();
            });
            $(document).off('click', '.duplicate-pricing-tier').on('click', '.duplicate-pricing-tier', function() {
                var $row = $(this).closest('.pt-row');
                var copy = readPricingTier($row);
                copy.featured = false;
                $row.after(buildPricingTierRow(copy));
                changed();
            });
            $(document).off('click', '.remove-pricing-tier').on('click', '.remove-pricing-tier', function() {
                $(this).closest('.pt-row').remove();
                changed();
            });
            $(document).off('change.pricingFeatured').on('change.pricingFeatured', '.pt-featured', function () {
                $(this).closest('.pt-row').find('.pt-badge').prop('hidden', !this.checked);
            });
            $(document).off('click.pricingTile').on('click.pricingTile', '.pricing-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.pricing-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#pricing-tiers-columns').val($tile.data('value'));
                changed();
            });
            $(document).off('input.pricingPreview change.pricingPreview')
                .on('input.pricingPreview change.pricingPreview', '#pricing-tiers-list input, #pricing-tiers-list textarea', drawPricingPreview);
            if ($list[0] && window.Sortable) {
                Sortable.create($list[0], { handle: '.pt-handle', animation: 150, onEnd: changed });
            }
            bindColourFields('pricing', changed);
            drawPricingPreview();
        },
        collectData: function(block) {
            var tiers = $('#pricing-tiers-list .pt-row').map(function () { return readPricingTier($(this)); }).get();
            return {
                content: $.extend({}, block.content, { tiers: tiers }),
                settings: $.extend({}, block.settings, {
                    columns: parseInt($('#pricing-tiers-columns').val(), 10) || 3,
                    card_style: $('#pricing-card-style').val() || 'clean',
                    card_color: $('#pricing-card-color-text').val() || '',
                    button_color: $('#pricing-button-color-text').val() || '',
                    featured_color: $('#pricing-featured-color-text').val() || ''
                })
            };
        }
    });

    PageEditor.registerBlockType('icon_box', {
        // The admin loads Font Awesome 5.2, and fa-icons only arrived in 5.3.
        icon: 'fa-cubes',
        label: 'Icon Box',
        defaults: { content: { items: [] }, settings: { columns: 3, layout: 'vertical', card_style: 'plain', icon_shape: 'none', icon_color: '', display: 'grid', autoplay: false, interval: 5000 } },
        renderPreview: function(block) {
            var items = block.content && block.content.items ? block.content.items : [];
            if (!items.length) return '<em class="text-muted">No icon boxes added</em>';
            return iconBoxGridHtml(items, iconBoxLook(block.settings || {}), true);
        },
        renderEditor: function(block) {
            var items = block.content && block.content.items ? block.content.items : [];
            var settings = block.settings || {};
            var look = iconBoxLook(settings);
            var rowsHtml = items.map(function (it) { return buildIconBoxRow(it); }).join('');
            var colsArt = function (n) { var c = ''; for (var i = 0; i < n; i++) c += '<i></i>'; return '<span class="vc-shape vg-cols" style="--n:' + n + '">' + c + '</span>'; };
            var boxArt = function (cls) { return '<span class="vc-shape ib-art ' + cls + '"><b><s></s><u></u><u class="short"></u></b><b><s></s><u></u><u class="short"></u></b></span>'; };
            var shapeArt = function (cls) { return '<span class="vc-shape ib-shape-art ' + cls + '"><b><span class="fas fa-star"></span></b></span>'; };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="iconbox-live-preview" class="vc-preview"></div>' +

                '<div class="vc-section-title">How to show them</div>' +
                '<input type="hidden" id="iconbox-display" value="' + look.display + '">' +
                carouselTiles('iconbox-display', look.display, [
                    { value: 'grid', label: 'Side by side · all at once', art: '<span class="vc-shape vg-cols" style="--n:3"><i></i><i></i><i></i></span>' },
                    { value: 'slider', label: 'Slider · arrows, dots and swipe', art: '<span class="vc-shape ib-slide-art"><b>&#8249;</b><i></i><i></i><i></i><b>&#8250;</b></span>' }
                ], 'vela-tiles--2', 'iconbox-tile') +
                '<div id="iconbox-slider-options" class="mb-3"' + (look.display === 'slider' ? '' : ' hidden') + '>' +
                    '<div class="form-check">' +
                        '<input type="checkbox" class="form-check-input" id="iconbox-autoplay"' + (look.autoplay ? ' checked' : '') + '>' +
                        '<label class="form-check-label" for="iconbox-autoplay">Move on by itself <small class="text-muted">— pauses while someone points at it</small></label>' +
                    '</div>' +
                    '<div class="form-group mt-2 mb-0" id="iconbox-interval-group"' + (look.autoplay ? '' : ' hidden') + '><label for="iconbox-interval" class="mb-1" style="font-size:12px;font-weight:600;">Seconds per move</label>' +
                        '<input type="number" class="form-control form-control-sm" id="iconbox-interval" value="' + (Math.round(look.interval / 100) / 10) + '" min="2" step="0.5" style="max-width:120px;">' +
                    '</div>' +
                '</div>' +

                '<div class="vc-section-title" id="iconbox-columns-title">Boxes in a row <small>— how many sit side by side; add or remove boxes below</small></div>' +
                '<input type="hidden" id="iconbox-columns" value="' + look.columns + '">' +
                carouselTiles('iconbox-columns', look.columns, [2, 3, 4].map(function (n) {
                    return { value: n, label: n + ' across', art: colsArt(n) };
                }), 'vela-tiles--3', 'iconbox-tile') +
                '<div class="alert alert-info py-1 px-2 mb-2" id="iconbox-columns-note" hidden style="font-size:.85rem;"></div>' +

                '<div class="vc-section-title">Icon position</div>' +
                '<input type="hidden" id="iconbox-layout" value="' + look.layout + '">' +
                carouselTiles('iconbox-layout', look.layout, [
                    { value: 'vertical', label: 'On top · words centred', art: boxArt('ib-art--vertical') },
                    { value: 'horizontal', label: 'On the left · words beside it', art: boxArt('ib-art--horizontal') }
                ], 'vela-tiles--2', 'iconbox-tile') +

                '<div class="vc-section-title">Box style</div>' +
                '<input type="hidden" id="iconbox-card-style" value="' + look.style + '">' +
                carouselTiles('iconbox-card-style', look.style, [
                    { value: 'plain', label: 'Plain · no box', art: boxArt('ib-art--vertical ib-art--plain') },
                    { value: 'soft', label: 'Soft · tinted box', art: boxArt('ib-art--vertical ib-art--soft') },
                    { value: 'outline', label: 'Outline · thin edge', art: boxArt('ib-art--vertical ib-art--outline') }
                ], 'vela-tiles--3', 'iconbox-tile') +

                '<div class="vc-section-title">Behind the icon</div>' +
                '<input type="hidden" id="iconbox-icon-shape" value="' + look.shape + '">' +
                carouselTiles('iconbox-icon-shape', look.shape, [
                    { value: 'none', label: 'Nothing · icon only', art: shapeArt('ib-shape-art--none') },
                    { value: 'circle', label: 'Circle', art: shapeArt('ib-shape-art--circle') },
                    { value: 'square', label: 'Rounded square', art: shapeArt('ib-shape-art--square') }
                ], 'vela-tiles--3', 'iconbox-tile') +

                '<details class="pricing-colours mb-3"' + (settings.icon_color ? ' open' : '') + '>' +
                    '<summary class="vc-section-title" style="cursor:pointer;display:list-item;">Icon colour <small>— follows the theme until you pick one; a shape behind the icon takes a pale tint of it</small></summary>' +
                    colourField('iconbox-icon-color', 'Icons', settings.icon_color, 'iconbox') +
                '</details>' +

                '<div class="vc-section-title">Boxes <small>— drag <i class="fas fa-grip-vertical"></i> to change the order</small></div>' +
                '<div id="iconbox-items-list">' + rowsHtml + '</div>' +
                '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;">' +
                    '<button type="button" class="btn btn-sm btn-success" id="add-iconbox-item"><i class="fas fa-plus mr-1"></i> Add box</button>' +
                    '<button type="button" class="btn btn-sm btn-outline-info" id="iconbox-example"' + (items.length ? ' hidden' : '') + '><i class="fas fa-magic mr-1"></i> Start from an example (3 boxes)</button>' +
                '</div>';
        },
        initEditor: function(block) {
            initIconBoxEditor(block);
        },
        collectData: function(block) {
            var items = $('#iconbox-items-list .ib-row').map(function () { return readIconBoxItem($(this)); }).get();
            var look = iconBoxLook(iconBoxDialogSettings());
            return {
                content: $.extend({}, block.content, { items: items }),
                settings: $.extend({}, block.settings, {
                    columns: look.columns,
                    layout: look.layout,
                    card_style: look.style,
                    icon_shape: look.shape,
                    icon_color: $('#iconbox-icon-color-text').val() || '',
                    display: look.display,
                    autoplay: look.autoplay,
                    interval: look.interval
                })
            };
        }
    });

    // --- Categories grid --------------------------------------------------
    //
    // The block lists the site's own categories, so the dialog is about which
    // ones and how they look, drawn from the real categories as it goes. It
    // was two number boxes and a checkbox, and the only way to see the result
    // was to save and open the page.

    function siteCategories() {
        return (window.PageEditorConfig && window.PageEditorConfig.categories) || [];
    }

    function categoriesGridSettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        var ids = (Array.isArray(s.category_ids) ? s.category_ids : []).map(function (id) { return parseInt(id, 10); })
            .filter(function (id, i, all) { return id > 0 && all.indexOf(id) === i; });
        return {
            columns: Math.max(1, Math.min(6, parseInt(s.columns, 10) || 3)),
            max_count: Math.max(1, Math.min(50, parseInt(s.max_count, 10) || 12)),
            show_post_count: s.show_post_count !== false && s.show_post_count !== 'false' && s.show_post_count !== 0,
            hide_empty: s.hide_empty === true || s.hide_empty === 'true' || s.hide_empty === 1,
            source: one(s.source, ['all', 'chosen']),
            category_ids: ids,
            card_style: one(s.card_style, ['image', 'overlay', 'compact', 'pills']),
            ratio: one(s.ratio, ['auto', '16x9', '4x3', '1x1'])
        };
    }

    // The categories the page will show for these settings — the same choice
    // categories_grid.blade.php makes.
    function categoriesGridPick(s) {
        var all = siteCategories().filter(function (c) { return !s.hide_empty || c.posts > 0; });
        if (s.source === 'chosen' && s.category_ids.length) {
            return s.category_ids.map(function (id) {
                return all.filter(function (c) { return c.id === id; })[0];
            }).filter(Boolean);
        }
        return all.slice(0, s.max_count);
    }

    function categoriesGridHtml(s, mini) {
        var cats = categoriesGridPick(s);
        if (!cats.length) return '';
        var cols = Math.max(1, Math.min(s.columns, cats.length));
        var anyImage = cats.some(function (c) { return c.image; });
        var pictured = s.card_style === 'image' || s.card_style === 'overlay';
        var shown = mini ? cats.slice(0, s.card_style === 'pills' ? 8 : cols * 2) : cats;
        return '<div class="cgp cgp--' + s.card_style + ' cgp--ratio-' + s.ratio + (mini ? ' cgp--mini' : '') + '" style="--cols:' + cols + '">' +
            shown.map(function (c) {
                var icon = '<i class="' + escHtml(c.icon || 'fas fa-folder') + '"></i>';
                var media = '';
                if (pictured && c.image) media = '<span class="cgp-media"><img src="' + escHtml(c.image) + '" alt=""></span>';
                else if (pictured && anyImage) media = '<span class="cgp-media cgp-media--icon">' + icon + '</span>';
                else if (!pictured) media = '<span class="cgp-icon">' + icon + '</span>';
                return '<span class="cgp-card' + (pictured && c.image ? ' has-image' : '') + (media && pictured && !c.image ? ' has-panel' : '') + '">' + media +
                    '<span class="cgp-body"><span class="cgp-title">' + escHtml(c.name) + '</span>' +
                    (s.show_post_count ? '<span class="cgp-count">' + c.posts + ' post' + (c.posts === 1 ? '' : 's') + '</span>' : '') +
                    '</span></span>';
            }).join('') + '</div>';
    }

    function categoriesGridDialogSettings() {
        return categoriesGridSettings({
            columns: $('#catgrid-columns').val(),
            max_count: $('#catgrid-max').val(),
            show_post_count: $('#catgrid-count').is(':checked'),
            hide_empty: $('#catgrid-hide-empty').is(':checked'),
            source: $('#catgrid-source').val(),
            category_ids: $('#catgrid-chooser .cg-choice').filter(function () { return $(this).find('.cg-check').is(':checked'); })
                .map(function () { return $(this).data('id'); }).get(),
            card_style: $('#catgrid-style').val(),
            ratio: $('#catgrid-ratio').val()
        });
    }

    function drawCategoriesGridPreview() {
        var box = document.getElementById('catgrid-live-preview');
        if (!box) return;
        var s = categoriesGridDialogSettings();
        var cats = categoriesGridPick(s);
        var chosenMode = s.source === 'chosen';

        $('#catgrid-all-options').prop('hidden', chosenMode);
        $('#catgrid-chooser-wrap').prop('hidden', !chosenMode);
        $('#catgrid-ratio-wrap').prop('hidden', s.card_style === 'compact' || s.card_style === 'pills');
        $('#catgrid-columns-wrap').prop('hidden', s.card_style === 'pills');
        $('#catgrid-chooser .cg-choice').each(function () {
            $(this).toggleClass('is-on', $(this).find('.cg-check').is(':checked'));
        });

        var total = siteCategories().length;
        var foot;
        if (!total) {
            foot = '';
        } else if (chosenMode && !s.category_ids.length) {
            foot = 'Nothing ticked yet, so the page shows every category — tick the ones you want below.';
            cats = categoriesGridPick($.extend({}, s, { source: 'all' }));
        } else {
            foot = cats.length + ' of ' + total + ' categor' + (total === 1 ? 'y' : 'ies') +
                (s.hide_empty && cats.length < total ? ' · ones with no posts are hidden' : '') +
                (s.card_style === 'pills' ? ' · one line that wraps; it scrolls sideways on a phone' : ' · two in a row on a tablet, one on a phone');
        }

        var drawn = chosenMode && !s.category_ids.length ? categoriesGridHtml($.extend({}, s, { source: 'all' }), false) : categoriesGridHtml(s, false);
        box.innerHTML = !total
            ? '<div class="vc-preview-empty">This site has no categories yet. <a href="' + escHtml((window.PageEditorConfig && window.PageEditorConfig.categoriesCreateUrl) || '#') + '" target="_blank">Add a category</a>, then come back.</div>'
            : (drawn || '<div class="vc-preview-empty">No category to show — every one is hidden because it has no posts.</div>') +
              (foot ? '<div class="vc-p-foot">' + escHtml(foot) + '</div>' : '');
    }

    function categoriesChooserHtml(s) {
        var cats = siteCategories();
        if (!cats.length) return '<div class="text-muted small">No categories yet.</div>';
        // Ticked ones first, in their chosen order; the rest after, as listed.
        var ticked = s.category_ids.map(function (id) { return cats.filter(function (c) { return c.id === id; })[0]; }).filter(Boolean);
        var rest = cats.filter(function (c) { return s.category_ids.indexOf(c.id) === -1; });
        return ticked.concat(rest).map(function (c) {
            var on = s.category_ids.indexOf(c.id) > -1;
            return '<div class="cg-choice' + (on ? ' is-on' : '') + '" data-id="' + c.id + '">' +
                '<span class="cg-handle" title="Drag to reorder"><i class="fas fa-grip-vertical"></i></span>' +
                '<label class="cg-label"><input type="checkbox" class="cg-check"' + (on ? ' checked' : '') + '>' +
                (c.image ? '<img class="cg-thumb" src="' + escHtml(c.image) + '" alt="">' : '<span class="cg-thumb cg-thumb--icon"><i class="' + escHtml(c.icon || 'fas fa-folder') + '"></i></span>') +
                '<span class="cg-name">' + escHtml(c.name) + '</span>' +
                '<span class="cg-posts">' + c.posts + ' post' + (c.posts === 1 ? '' : 's') + '</span>' +
            '</label></div>';
        }).join('');
    }

    PageEditor.registerBlockType('categories_grid', {
        icon: 'fa-th-large',
        label: 'Categories Grid',
        defaults: { content: {}, settings: { columns: 3, max_count: 12, show_post_count: true, hide_empty: false, source: 'all', category_ids: [], card_style: 'image', ratio: 'auto' } },
        renderPreview: function(block) {
            var s = categoriesGridSettings(block.settings || {});
            var html = categoriesGridHtml(s, true);
            return html || '<em class="text-muted">Categories Grid — no categories to show yet</em>';
        },
        renderEditor: function(block) {
            var s = categoriesGridSettings(block.settings || {});
            var colsArt = function (n) { var c = ''; for (var i = 0; i < n; i++) c += '<i></i>'; return '<span class="vc-shape vg-cols" style="--n:' + n + '">' + c + '</span>'; };
            var styleArt = function (kind) {
                var card = {
                    image: '<b class="cga-card"><s class="cga-pic"></s><u></u></b>',
                    overlay: '<b class="cga-card cga-card--overlay"><s class="cga-pic"></s><u></u></b>',
                    compact: '<b class="cga-card cga-card--compact"><s class="cga-dot"></s><u></u></b>',
                    pills: '<b class="cga-pill"><s class="cga-dot"></s><u></u></b>'
                }[kind];
                return '<span class="vc-shape cga cga--' + kind + '">' + card + card + (kind === 'pills' ? card + card : card) + '</span>';
            };
            var ratioArt = function (r) { return '<span class="vc-shape cgr"><b class="cgr-box cgr-box--' + r + '"></b></span>'; };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="catgrid-live-preview" class="vc-preview"></div>' +

                '<div class="vc-section-title">Which categories</div>' +
                '<input type="hidden" id="catgrid-source" value="' + s.source + '">' +
                carouselTiles('catgrid-source', s.source, [
                    { value: 'all', label: 'All · in the order of the categories screen', art: '<span class="vc-shape vg-cols" style="--n:4"><i></i><i></i><i></i><i></i></span>' },
                    { value: 'chosen', label: 'Choose which · and their order', art: '<span class="vc-shape cg-pick-art"><b class="on"></b><b></b><b class="on"></b><b></b></span>' }
                ], 'vela-tiles--2', 'catgrid-tile') +
                '<div id="catgrid-all-options" class="form-group"' + (s.source === 'all' ? '' : ' hidden') + '>' +
                    '<label for="catgrid-max" class="mb-1" style="font-size:12px;font-weight:600;">Show up to</label>' +
                    '<div class="d-flex align-items-center" style="gap:8px;"><input type="number" class="form-control form-control-sm" id="catgrid-max" value="' + s.max_count + '" min="1" max="50" style="max-width:90px;"><span class="text-muted small">categories</span></div>' +
                '</div>' +
                '<div id="catgrid-chooser-wrap" class="mb-3"' + (s.source === 'chosen' ? '' : ' hidden') + '>' +
                    '<small class="text-muted d-block mb-1">Tick the ones to show; drag <i class="fas fa-grip-vertical"></i> to set their order.</small>' +
                    '<div id="catgrid-chooser">' + categoriesChooserHtml(s) + '</div>' +
                '</div>' +
                '<div class="form-check">' +
                    '<input type="checkbox" class="form-check-input" id="catgrid-hide-empty"' + (s.hide_empty ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="catgrid-hide-empty">Hide categories with no posts <small class="text-muted">— their page would be empty</small></label>' +
                '</div>' +
                '<div class="form-check mb-3">' +
                    '<input type="checkbox" class="form-check-input" id="catgrid-count"' + (s.show_post_count ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="catgrid-count">Show how many posts each has</label>' +
                '</div>' +

                '<div class="vc-section-title">Card style <small>— a category with no picture shows its icon</small></div>' +
                '<input type="hidden" id="catgrid-style" value="' + s.card_style + '">' +
                carouselTiles('catgrid-style', s.card_style, [
                    { value: 'image', label: 'Picture on top', art: styleArt('image') },
                    { value: 'overlay', label: 'Name on the picture', art: styleArt('overlay') },
                    { value: 'compact', label: 'Icon and name', art: styleArt('compact') },
                    { value: 'pills', label: 'Pills in a line', art: styleArt('pills') }
                ], 'vela-tiles--4', 'catgrid-tile') +

                '<div id="catgrid-ratio-wrap"' + (s.card_style === 'compact' || s.card_style === 'pills' ? ' hidden' : '') + '>' +
                    '<div class="vc-section-title">Picture shape</div>' +
                    '<input type="hidden" id="catgrid-ratio" value="' + s.ratio + '">' +
                    carouselTiles('catgrid-ratio', s.ratio, [
                        { value: 'auto', label: 'Short strip', art: ratioArt('auto') },
                        { value: '16x9', label: 'Wide · 16:9', art: ratioArt('16x9') },
                        { value: '4x3', label: 'Classic · 4:3', art: ratioArt('4x3') },
                        { value: '1x1', label: 'Square', art: ratioArt('1x1') }
                    ], 'vela-tiles--4', 'catgrid-tile') +
                '</div>' +

                '<div id="catgrid-columns-wrap"' + (s.card_style === 'pills' ? ' hidden' : '') + '>' +
                    '<div class="vc-section-title">Cards in a row</div>' +
                    '<input type="hidden" id="catgrid-columns" value="' + s.columns + '">' +
                    carouselTiles('catgrid-columns', s.columns, [2, 3, 4].map(function (n) {
                        return { value: n, label: n + ' across', art: colsArt(n) };
                    }), 'vela-tiles--3', 'catgrid-tile') +
                '</div>';
        },
        initEditor: function() {
            var changed = function () { _blockEditTouched = true; drawCategoriesGridPreview(); };
            $(document).off('click.catgrid').on('click.catgrid', '.catgrid-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.catgrid-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                changed();
            });
            $(document).off('input.catgrid change.catgrid')
                .on('input.catgrid change.catgrid', '#catgrid-max, #catgrid-count, #catgrid-hide-empty, #catgrid-chooser .cg-check', changed);
            var chooser = document.getElementById('catgrid-chooser');
            if (chooser && window.Sortable) {
                Sortable.create(chooser, { handle: '.cg-handle', animation: 150, onEnd: changed });
            }
            drawCategoriesGridPreview();
        },
        collectData: function(block) {
            var s = categoriesGridDialogSettings();
            return {
                content: $.extend({}, block.content),
                settings: $.extend({}, block.settings, s)
            };
        }
    });

    // --- Posts grid ------------------------------------------------------
    //
    // Which posts, laid out how, saying what — with the site's own posts drawn
    // as it goes. The preview asks the server, which answers with the code
    // the page renders with (Services\Blocks\PostsGrid). The dialog was five
    // bare inputs, and skip was only reachable by the AI.

    function postsGridSettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        var flag = function (value, dflt) {
            if (value === undefined || value === null || value === '') return dflt;
            return value === true || value === 'true' || value === 1 || value === '1';
        };
        var ids = function (list) {
            return (Array.isArray(list) ? list : []).map(function (id) { return parseInt(id, 10); })
                .filter(function (id, i, all) { return id > 0 && all.indexOf(id) === i; });
        };
        var categoryIds = ids(s.category_ids);
        if (!categoryIds.length && s.category_id) categoryIds = ids([s.category_id]);
        return {
            source: one(s.source, ['latest', 'chosen']),
            post_ids: ids(s.post_ids),
            category_ids: categoryIds,
            order_by: one(s.order_by, ['newest', 'oldest', 'title_asc', 'title_desc']),
            max_count: Math.max(1, Math.min(50, parseInt(s.max_count, 10) || 12)),
            skip: Math.max(0, Math.min(50, parseInt(s.skip, 10) || 0)),
            columns: Math.max(1, Math.min(6, parseInt(s.columns, 10) || 3)),
            layout: one(s.layout, ['grid', 'featured', 'list', 'slider']),
            card_style: one(s.card_style, ['bordered', 'soft', 'plain']),
            ratio: one(s.ratio, ['auto', '16x9', '4x3', '1x1']),
            show_image: flag(s.show_image, true),
            show_excerpt: flag(s.show_excerpt, true),
            show_date: flag(s.show_date, true),
            show_category: flag(s.show_category, false),
            show_author: flag(s.show_author, false),
            show_reading_time: flag(s.show_reading_time, false),
            autoplay: flag(s.autoplay, false),
            interval: Math.max(2000, parseInt(s.interval, 10) || 5000),
            button_text: $.trim(s.button_text || ''),
            button_url: $.trim(s.button_url || '')
        };
    }

    function postsGridDialogSettings() {
        return postsGridSettings({
            source: $('#postgrid-source').val(),
            post_ids: $('#postgrid-chosen .pg-chosen').map(function () { return $(this).data('id'); }).get(),
            category_ids: $('#postgrid-cats .pg-cat.is-on').map(function () { return $(this).data('id'); }).get(),
            order_by: $('#postgrid-order').val(),
            max_count: $('#postgrid-max').val(),
            skip: $('#postgrid-skip').val(),
            columns: $('#postgrid-columns').val(),
            layout: $('#postgrid-layout').val(),
            card_style: $('#postgrid-style').val(),
            ratio: $('#postgrid-ratio').val(),
            show_image: $('#postgrid-show-image').is(':checked'),
            show_excerpt: $('#postgrid-show-excerpt').is(':checked'),
            show_date: $('#postgrid-show-date').is(':checked'),
            show_category: $('#postgrid-show-category').is(':checked'),
            show_author: $('#postgrid-show-author').is(':checked'),
            show_reading_time: $('#postgrid-show-reading').is(':checked'),
            autoplay: $('#postgrid-autoplay').is(':checked'),
            interval: (parseFloat($('#postgrid-interval').val()) || 5) * 1000,
            button_text: $('#postgrid-button-text').val(),
            button_url: $('#postgrid-button-url').val()
        });
    }

    function postGridCardHtml(c, s, variant, panels) {
        var meta = [];
        if (s.show_date && c.date) meta.push(c.date);
        if (s.show_author && c.author) meta.push('By ' + c.author);
        if (s.show_reading_time) meta.push(c.minutes + ' min read');
        var media = '';
        if (s.show_image && c.image) media = '<span class="pgp-media"><img src="' + escHtml(c.image) + '" alt=""></span>';
        else if (s.show_image && panels) media = '<span class="pgp-media pgp-media--empty"></span>';
        var limit = variant === 'lead' ? 160 : 90;
        var excerpt = c.excerpt && c.excerpt.length > limit ? c.excerpt.substring(0, limit) + '…' : c.excerpt;
        return '<span class="pgp-card pgp-card--' + variant + '">' + media +
            '<span class="pgp-body">' +
                (s.show_category && c.category ? '<span class="pgp-cat">' + escHtml(c.category) + '</span>' : '') +
                '<span class="pgp-title">' + escHtml(c.title) + '</span>' +
                (s.show_excerpt && excerpt ? '<span class="pgp-excerpt">' + escHtml(excerpt) + '</span>' : '') +
                (meta.length ? '<span class="pgp-meta">' + escHtml(meta.join(' · ')) + '</span>' : '') +
            '</span></span>';
    }

    function postsGridPreviewHtml(cards, s) {
        if (!cards.length) return '';
        var panels = s.show_image && cards.some(function (c) { return c.image; }) && cards.some(function (c) { return !c.image; });
        var cls = 'pgp pgp--' + s.layout + ' pgp--' + s.card_style + ' pgp--ratio-' + s.ratio;
        var cols = Math.max(1, Math.min(s.columns, cards.length));
        if (s.layout === 'featured' && cards.length > 1) {
            return '<div class="' + cls + '">' + postGridCardHtml(cards[0], s, 'lead', panels) +
                '<span class="pgp-rest">' + cards.slice(1, 5).map(function (c) { return postGridCardHtml(c, s, 'row', panels); }).join('') + '</span></div>';
        }
        if (s.layout === 'list') {
            return '<div class="' + cls + '">' + cards.slice(0, 4).map(function (c) { return postGridCardHtml(c, s, 'row', panels); }).join('') + '</div>';
        }
        if (s.layout === 'slider') {
            var per = Math.min(4, cols);
            var moving = cards.length > per;
            return '<div class="pgp-slider">' + (moving ? '<span class="ibp-arrow">&#8249;</span>' : '') +
                '<div class="' + cls.replace('pgp--slider', 'pgp--grid') + '" style="--cols:' + per + '">' + cards.slice(0, per).map(function (c) { return postGridCardHtml(c, s, 'card', panels); }).join('') + '</div>' +
                (moving ? '<span class="ibp-arrow">&#8250;</span>' : '') + '</div>' +
                (moving ? '<div class="ibp-dots">' + cards.slice(0, cards.length - per + 1).map(function (x, i) { return '<i' + (i ? '' : ' class="on"') + '></i>'; }).join('') + '</div>' : '');
        }
        return '<div class="' + cls.replace('pgp--featured', 'pgp--grid') + '" style="--cols:' + cols + '">' +
            cards.slice(0, cols * 2).map(function (c) { return postGridCardHtml(c, s, 'card', panels); }).join('') + '</div>';
    }

    var _postsGridPreviewTimer = null;
    var _postsGridPreviewSeq = 0;
    var _postsGridLastCards = null;

    function drawPostsGridPreview(refetch) {
        var box = document.getElementById('postgrid-live-preview');
        if (!box) return;
        var s = postsGridDialogSettings();
        var chosen = s.source === 'chosen';

        $('#postgrid-latest-options').prop('hidden', chosen);
        $('#postgrid-chosen-wrap').prop('hidden', !chosen);
        $('#postgrid-columns-wrap').prop('hidden', s.layout === 'featured' || s.layout === 'list');
        $('#postgrid-columns-title').text(s.layout === 'slider' ? 'Cards at a time' : 'Cards in a row');
        $('#postgrid-slider-options').prop('hidden', s.layout !== 'slider');
        $('#postgrid-interval-group').prop('hidden', !s.autoplay);
        $('#postgrid-ratio-wrap').prop('hidden', !s.show_image);
        $('#postgrid-cats .pg-cat-all').toggleClass('is-on', !s.category_ids.length);

        var paint = function (cards) {
            var foot = cards.length + ' post' + (cards.length === 1 ? '' : 's');
            if (chosen && !s.post_ids.length) foot = 'Nothing picked yet, so the page shows the latest posts — search below to pick some.';
            else if (s.layout === 'featured') foot += ' · the first large, the rest beside it; stacked on a phone';
            else if (s.layout === 'list') foot += ' · one under another, picture beside the words';
            else if (s.layout === 'slider') foot += cards.length > Math.min(4, s.columns) ? ' · ' + Math.min(4, s.columns) + ' at a time, with arrows, dots and swipe' : ' · all fit at once, so the slider stands still';
            else foot += ' · up to ' + s.columns + ' in a row, two on a tablet, one on a phone';
            if (s.button_text) foot += ' · with a "' + s.button_text + '" link underneath';
            box.innerHTML = cards.length
                ? postsGridPreviewHtml(cards, s) + '<div class="vc-p-foot">' + escHtml(foot) + '</div>'
                : '<div class="vc-preview-empty">No published post matches' + (s.category_ids.length ? ' these categories' : '') + (s.skip ? ' after skipping ' + s.skip : '') + '.</div>';
        };

        // Only which posts needs the server; how they look is drawn from what
        // it last sent, so clicking through styles does not wait on a request.
        if (!refetch && _postsGridLastCards) {
            paint(_postsGridLastCards);
            return;
        }
        var url = window.PageEditorConfig && window.PageEditorConfig.postsGridPreviewUrl;
        if (!url) { box.innerHTML = '<div class="vc-preview-empty">Preview unavailable.</div>'; return; }
        clearTimeout(_postsGridPreviewTimer);
        _postsGridPreviewTimer = setTimeout(function () {
            var seq = ++_postsGridPreviewSeq;
            if (!_postsGridLastCards) box.innerHTML = '<div class="vc-preview-empty"><i class="fas fa-spinner fa-spin"></i> Loading your posts…</div>';
            var query = $.extend({}, s, chosen && !s.post_ids.length ? { source: 'latest' } : {});
            $.getJSON(url, { settings: JSON.stringify(query) }).done(function (res) {
                if (seq !== _postsGridPreviewSeq) return; // a newer answer is on its way
                _postsGridLastCards = (res && res.cards) || [];
                drawPostsGridPreview(false);
            }).fail(function () {
                if (seq === _postsGridPreviewSeq) box.innerHTML = '<div class="vc-preview-empty">The preview could not load. The block still saves.</div>';
            });
        }, 250);
    }

    function postsGridChosenRow(p) {
        return '<div class="pg-chosen" data-id="' + p.id + '">' +
            '<span class="cg-handle" title="Drag to reorder"><i class="fas fa-grip-vertical"></i></span>' +
            (p.image ? '<img class="cg-thumb" src="' + escHtml(p.image) + '" alt="">' : '<span class="cg-thumb cg-thumb--icon"><i class="far fa-file-alt"></i></span>') +
            '<span class="cg-name">' + escHtml(p.title) + '</span>' +
            '<span class="cg-posts">' + escHtml(p.date || '') + '</span>' +
            '<button type="button" class="btn btn-sm btn-light pg-unpick" title="Take it off the list"><i class="fas fa-times"></i></button>' +
        '</div>';
    }

    PageEditor.registerBlockType('posts_grid', {
        icon: 'fa-newspaper',
        label: 'Posts Grid',
        defaults: { content: {}, settings: {
            source: 'latest', post_ids: [], category_ids: [], order_by: 'newest', max_count: 12, skip: 0, columns: 3,
            layout: 'grid', card_style: 'bordered', ratio: 'auto',
            show_image: true, show_excerpt: true, show_date: true, show_category: false, show_author: false, show_reading_time: false,
            autoplay: false, interval: 5000, button_text: '', button_url: ''
        } },
        renderPreview: function(block) {
            var s = postsGridSettings(block.settings || {});
            var cats = (window.PageEditorConfig && window.PageEditorConfig.categories) || [];
            var which = s.source === 'chosen' && s.post_ids.length
                ? s.post_ids.length + ' picked post' + (s.post_ids.length === 1 ? '' : 's')
                : 'Latest ' + s.max_count + (s.category_ids.length ? ' in ' + s.category_ids.map(function (id) {
                    var c = cats.filter(function (x) { return x.id === id; })[0]; return c ? c.name : '#' + id;
                }).join(', ') : '') + (s.skip ? ', skipping ' + s.skip : '');
            var how = { grid: s.columns + ' across', featured: 'first one large', list: 'as a list', slider: 'slider, ' + Math.min(4, s.columns) + ' at a time' }[s.layout];
            return '<div class="pg-canvas pg-canvas--' + s.layout + '"><span class="pg-canvas-art">' +
                (s.layout === 'featured' ? '<i class="big"></i><i></i><i></i>' : s.layout === 'list' ? '<i class="row"></i><i class="row"></i><i class="row"></i>' : '<i></i><i></i><i></i>') +
                '</span><span><strong>Posts Grid</strong><br><small class="text-muted">' + escHtml(which) + ' · ' + escHtml(how) + '</small></span></div>';
        },
        renderEditor: function(block) {
            var s = postsGridSettings(block.settings || {});
            var cats = (window.PageEditorConfig && window.PageEditorConfig.categories) || [];
            _postsGridLastCards = null;
            var colsArt = function (n) { var c = ''; for (var i = 0; i < n; i++) c += '<i></i>'; return '<span class="vc-shape vg-cols" style="--n:' + n + '">' + c + '</span>'; };
            var layoutArt = {
                grid: '<span class="vc-shape pga pga--grid"><b></b><b></b><b></b></span>',
                featured: '<span class="vc-shape pga pga--featured"><b class="big"></b><span><b></b><b></b><b></b></span></span>',
                list: '<span class="vc-shape pga pga--list"><b></b><b></b><b></b></span>',
                slider: '<span class="vc-shape ib-slide-art"><b>&#8249;</b><i></i><i></i><i></i><b>&#8250;</b></span>'
            };
            var styleArt = function (kind) { return '<span class="vc-shape pgs pgs--' + kind + '"><b><s></s><u></u></b><b><s></s><u></u></b><b><s></s><u></u></b></span>'; };
            var ratioArt = function (r) { return '<span class="vc-shape cgr"><b class="cgr-box cgr-box--' + r + '"></b></span>'; };
            var check = function (id, label, on, hint) {
                return '<div class="form-check pg-check"><input type="checkbox" class="form-check-input" id="' + id + '"' + (on ? ' checked' : '') + '>' +
                    '<label class="form-check-label" for="' + id + '">' + label + (hint ? ' <small class="text-muted">— ' + hint + '</small>' : '') + '</label></div>';
            };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="postgrid-live-preview" class="vc-preview"></div>' +

                '<div class="vc-section-title">Which posts</div>' +
                '<input type="hidden" id="postgrid-source" value="' + s.source + '">' +
                carouselTiles('postgrid-source', s.source, [
                    { value: 'latest', label: 'Latest · new posts appear by themselves', art: colsArt(4) },
                    { value: 'chosen', label: 'Pick them · and their order', art: '<span class="vc-shape cg-pick-art"><b class="on"></b><b></b><b class="on"></b><b></b></span>' }
                ], 'vela-tiles--2', 'postgrid-tile') +

                '<div id="postgrid-latest-options"' + (s.source === 'latest' ? '' : ' hidden') + '>' +
                    '<label class="pg-label">From <small class="text-muted">— click to pick one or more</small></label>' +
                    '<div id="postgrid-cats" class="pg-cats">' +
                        '<button type="button" class="pg-cat pg-cat-all' + (s.category_ids.length ? '' : ' is-on') + '">All categories</button>' +
                        cats.map(function (c) {
                            return '<button type="button" class="pg-cat' + (s.category_ids.indexOf(c.id) > -1 ? ' is-on' : '') + '" data-id="' + c.id + '">' + escHtml(c.name) + ' <small>' + c.posts + '</small></button>';
                        }).join('') +
                    '</div>' +
                    '<div class="pg-fields">' +
                        '<div><label class="pg-label" for="postgrid-order">Order</label><select class="form-control form-control-sm" id="postgrid-order">' +
                            [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['title_asc', 'Title A–Z'], ['title_desc', 'Title Z–A']].map(function (o) {
                                return '<option value="' + o[0] + '"' + (s.order_by === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
                            }).join('') + '</select></div>' +
                        '<div><label class="pg-label" for="postgrid-max">How many</label><input type="number" class="form-control form-control-sm" id="postgrid-max" value="' + s.max_count + '" min="1" max="50"></div>' +
                        '<div><label class="pg-label" for="postgrid-skip">Skip the first</label><input type="number" class="form-control form-control-sm" id="postgrid-skip" value="' + s.skip + '" min="0" max="50"></div>' +
                    '</div>' +
                    '<small class="text-muted d-block mb-3">Skip when a post above already shows the newest one, so it does not appear twice.</small>' +
                '</div>' +

                '<div id="postgrid-chosen-wrap" class="mb-3"' + (s.source === 'chosen' ? '' : ' hidden') + '>' +
                    '<div class="pg-search"><i class="fas fa-search"></i><input type="search" class="form-control form-control-sm" id="postgrid-search" placeholder="Search published posts by title"></div>' +
                    '<div id="postgrid-results" class="pg-results" hidden></div>' +
                    '<div id="postgrid-chosen" class="mt-2"></div>' +
                    '<small class="text-muted d-block" id="postgrid-chosen-hint">Drag <i class="fas fa-grip-vertical"></i> to set the order.</small>' +
                '</div>' +

                '<div class="vc-section-title">Layout</div>' +
                '<input type="hidden" id="postgrid-layout" value="' + s.layout + '">' +
                carouselTiles('postgrid-layout', s.layout, [
                    { value: 'grid', label: 'Grid', art: layoutArt.grid },
                    { value: 'featured', label: 'First one large', art: layoutArt.featured },
                    { value: 'list', label: 'List', art: layoutArt.list },
                    { value: 'slider', label: 'Slider', art: layoutArt.slider }
                ], 'vela-tiles--4', 'postgrid-tile') +
                '<div id="postgrid-slider-options" class="mb-3"' + (s.layout === 'slider' ? '' : ' hidden') + '>' +
                    check('postgrid-autoplay', 'Move on by itself', s.autoplay, 'pauses while someone points at it') +
                    '<div class="form-group mt-2 mb-0" id="postgrid-interval-group"' + (s.autoplay ? '' : ' hidden') + '><label class="pg-label" for="postgrid-interval">Seconds per move</label>' +
                        '<input type="number" class="form-control form-control-sm" id="postgrid-interval" value="' + (Math.round(s.interval / 100) / 10) + '" min="2" step="0.5" style="max-width:120px;"></div>' +
                '</div>' +

                '<div id="postgrid-columns-wrap"' + (s.layout === 'featured' || s.layout === 'list' ? ' hidden' : '') + '>' +
                    '<div class="vc-section-title" id="postgrid-columns-title">' + (s.layout === 'slider' ? 'Cards at a time' : 'Cards in a row') + '</div>' +
                    '<input type="hidden" id="postgrid-columns" value="' + s.columns + '">' +
                    carouselTiles('postgrid-columns', s.columns, [2, 3, 4].map(function (n) {
                        return { value: n, label: n + ' across', art: colsArt(n) };
                    }), 'vela-tiles--3', 'postgrid-tile') +
                '</div>' +

                '<div class="vc-section-title">Card style</div>' +
                '<input type="hidden" id="postgrid-style" value="' + s.card_style + '">' +
                carouselTiles('postgrid-style', s.card_style, [
                    { value: 'bordered', label: 'Thin edge', art: styleArt('bordered') },
                    { value: 'soft', label: 'Tinted', art: styleArt('soft') },
                    { value: 'plain', label: 'No card', art: styleArt('plain') }
                ], 'vela-tiles--3', 'postgrid-tile') +

                '<div class="vc-section-title">Each card shows</div>' +
                '<div class="pg-checks">' +
                    check('postgrid-show-image', 'Picture', s.show_image) +
                    check('postgrid-show-excerpt', 'Excerpt', s.show_excerpt) +
                    check('postgrid-show-date', 'Date', s.show_date) +
                    check('postgrid-show-category', 'Category', s.show_category) +
                    check('postgrid-show-author', 'Author', s.show_author) +
                    check('postgrid-show-reading', 'Reading time', s.show_reading_time) +
                '</div>' +

                '<div id="postgrid-ratio-wrap"' + (s.show_image ? '' : ' hidden') + '>' +
                    '<div class="vc-section-title">Picture shape</div>' +
                    '<input type="hidden" id="postgrid-ratio" value="' + s.ratio + '">' +
                    carouselTiles('postgrid-ratio', s.ratio, [
                        { value: 'auto', label: 'Short strip', art: ratioArt('auto') },
                        { value: '16x9', label: 'Wide · 16:9', art: ratioArt('16x9') },
                        { value: '4x3', label: 'Classic · 4:3', art: ratioArt('4x3') },
                        { value: '1x1', label: 'Square', art: ratioArt('1x1') }
                    ], 'vela-tiles--4', 'postgrid-tile') +
                '</div>' +

                '<div class="vc-section-title">Link underneath <small>— optional, e.g. to every post</small></div>' +
                '<div class="pg-fields pg-fields--2">' +
                    '<div><label class="pg-label" for="postgrid-button-text">Link text</label><input type="text" class="form-control form-control-sm" id="postgrid-button-text" value="' + escHtml(s.button_text) + '" placeholder="e.g. See all posts"></div>' +
                    '<div><label class="pg-label" for="postgrid-button-url">Goes to <small class="text-muted">— empty for the posts page</small></label><input type="text" class="form-control form-control-sm vela-link-input" id="postgrid-button-url" value="' + escHtml(s.button_url) + '" placeholder="/posts"></div>' +
                '</div>';
        },
        initEditor: function(block) {
            var s0 = postsGridSettings((block && block.settings) || {});
            var refetch = function () { _blockEditTouched = true; drawPostsGridPreview(true); };
            var redraw = function () { _blockEditTouched = true; drawPostsGridPreview(false); };
            var searchUrl = window.PageEditorConfig && window.PageEditorConfig.postsGridSearchUrl;
            var $chosen = $('#postgrid-chosen');
            var syncChosenHint = function () { $('#postgrid-chosen-hint').prop('hidden', !$chosen.children().length); };

            // Fetching changes which posts; the rest only how they look.
            var fetchTiles = ['postgrid-source'];
            $(document).off('click.postgrid').on('click.postgrid', '.postgrid-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.postgrid-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                (fetchTiles.indexOf($tile.data('input')) > -1 ? refetch : redraw)();
            }).on('click.postgrid', '.pg-cat', function () {
                if ($(this).hasClass('pg-cat-all')) $('#postgrid-cats .pg-cat').removeClass('is-on');
                else $(this).toggleClass('is-on');
                refetch();
            }).on('click.postgrid', '.pg-result', function () {
                var p = $(this).data('post');
                if (!$chosen.find('.pg-chosen[data-id="' + p.id + '"]').length) $chosen.append(postsGridChosenRow(p));
                // Picked: the search has done its job, and is ready for the next.
                $('#postgrid-search').val('').trigger('focus');
                $('#postgrid-results').prop('hidden', true).empty();
                syncChosenHint();
                refetch();
            }).on('click.postgrid', '.pg-unpick', function () {
                $(this).closest('.pg-chosen').remove();
                syncChosenHint();
                refetch();
            });

            $(document).off('input.postgrid change.postgrid')
                .on('input.postgrid change.postgrid', '#postgrid-order, #postgrid-max, #postgrid-skip', refetch)
                .on('input.postgrid change.postgrid', '#postgrid-autoplay, #postgrid-interval, #postgrid-button-text, #postgrid-button-url, .pg-checks input', redraw);

            var searchTimer = null;
            $(document).off('input.postgridSearch').on('input.postgridSearch', '#postgrid-search', function () {
                var q = $.trim($(this).val());
                clearTimeout(searchTimer);
                if (!q || !searchUrl) { $('#postgrid-results').prop('hidden', true).empty(); return; }
                searchTimer = setTimeout(function () {
                    $.getJSON(searchUrl, { q: q }).done(function (res) {
                        var taken = $chosen.find('.pg-chosen').map(function () { return $(this).data('id'); }).get();
                        var rows = ((res && res.results) || []).filter(function (p) { return taken.indexOf(p.id) === -1; });
                        var $r = $('#postgrid-results').prop('hidden', false).empty();
                        if (!rows.length) { $r.append('<div class="pg-results-none">No other published post matches.</div>'); return; }
                        rows.forEach(function (p) {
                            $('<button type="button" class="pg-result"></button>').data('post', p)
                                .html('<i class="fas fa-plus"></i> <span>' + escHtml(p.title) + '</span> <small>' + escHtml(p.date || '') + '</small>')
                                .appendTo($r);
                        });
                    });
                }, 250);
            });

            // The picked posts are stored as ids; their titles come back from
            // the server, in the stored order.
            if (s0.post_ids.length && searchUrl) {
                $chosen.html('<div class="text-muted small"><i class="fas fa-spinner fa-spin"></i> Loading…</div>');
                $.getJSON(searchUrl, { ids: s0.post_ids.join(',') }).done(function (res) {
                    $chosen.html(((res && res.results) || []).map(postsGridChosenRow).join(''));
                    syncChosenHint();
                    drawPostsGridPreview(true);
                });
            }
            syncChosenHint();
            if ($chosen[0] && window.Sortable) {
                Sortable.create($chosen[0], { handle: '.cg-handle', animation: 150, onEnd: refetch });
            }
            drawPostsGridPreview(true);
        },
        collectData: function(block) {
            var s = postsGridDialogSettings();
            // Picked posts still loading are not the same as none picked.
            if ($('#postgrid-chosen .fa-spinner').length) s.post_ids = postsGridSettings(block.settings || {}).post_ids;
            var settings = $.extend({}, block.settings, s);
            // category_ids replaces the single category_id it grew out of.
            delete settings.category_id;
            return { content: {}, settings: settings };
        }
    });

    // --- Hero banner -----------------------------------------------------
    //
    // Height and overlay were typed as CSS (80vh, rgba(0,0,0,0.4)), nothing
    // showed whether the words could be read over the picture, and "left"
    // aligned text inside a centred column. The choices are drawings now, the
    // banner is drawn as it goes, and the picture has a point to keep in frame.
    // What the page does with each setting is Services\Blocks\Hero.

    function heroSettings(s) {
        var one = function (value, allowed, dflt) { return allowed.indexOf(value) > -1 ? value : (dflt === undefined ? allowed[0] : dflt); };
        var pct = function (v) { v = parseFloat(v); return isNaN(v) ? 50 : Math.max(0, Math.min(100, Math.round(v))); };
        var height = String(s.min_height || '80vh').toLowerCase().trim();
        if (['auto', '50vh', '80vh', '100vh'].indexOf(height) === -1 && !/^[0-9]{1,4}(\.[0-9]+)?(px|vh|svh|dvh|lvh|rem|em)$/.test(height)) height = '80vh';
        return {
            min_height: height,
            text_alignment: one(s.text_alignment, ['center', 'left', 'right']),
            vertical_align: one(s.vertical_align, ['center', 'top', 'bottom']),
            overlay_style: one(s.overlay_style, ['none', 'light', 'medium', 'dark', 'gradient_bottom', 'gradient_left'], null),
            overlay_color: s.overlay_color || '',
            background_overlay: s.background_overlay || 'rgba(0,0,0,0.4)',
            text_color_mode: one(s.text_color_mode, ['auto', 'light', 'dark']),
            focal_x: pct(s.focal_x),
            focal_y: pct(s.focal_y),
            mobile_background_image: s.mobile_background_image || '',
            heading_level: one(s.heading_level, ['auto', 'h1', 'h2']),
            button_style: one(s.button_style, ['solid', 'pill', 'outline']),
            button_color: s.button_color || ''
        };
    }

    // A hero saved as rgba(0,0,0,a) reads as the nearest strength; one that
    // is something else (a gradient an AI build wrote) keeps its own value
    // until an overlay is chosen.
    function heroLegacyOverlay(value) {
        var m = /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*([0-9.]+)\s*\)$/i.exec(String(value || '').trim());
        if (!m) return null;
        var a = parseFloat(m[1]);
        return a <= 0.05 ? 'none' : a < 0.35 ? 'light' : a < 0.55 ? 'medium' : 'dark';
    }

    function heroOverlayCss(s) {
        if (s.overlay_style === null) return s.background_overlay;
        var c = s.overlay_color ? swatchValue(s.overlay_color, '#000000') : '#000000';
        var mix = function (p) { return 'color-mix(in srgb, ' + c + ' ' + p + '%, transparent)'; };
        return {
            none: '', light: mix(25), medium: mix(45), dark: mix(65),
            gradient_bottom: 'linear-gradient(to top, ' + mix(80) + ', ' + mix(30) + ' 55%, transparent)',
            gradient_left: 'linear-gradient(to right, ' + mix(80) + ', ' + mix(35) + ' 55%, transparent)'
        }[s.overlay_style];
    }

    function heroInk(s, hasImage) {
        if (s.text_color_mode !== 'auto') return s.text_color_mode;
        // `theme` on the page; the dialog cannot know the theme, and the
        // block stylesheet's own colour for it is white.
        if (s.overlay_style === null || hasImage) return 'light';
        return ['medium', 'dark', 'gradient_bottom', 'gradient_left'].indexOf(s.overlay_style) > -1 ? 'light' : 'dark';
    }

    function heroPreviewHtml(c, s, image, mini) {
        var ink = heroInk(s, !!image);
        var overlay = heroOverlayCss(s);
        var h = { auto: mini ? 110 : 190, '50vh': mini ? 120 : 220, '80vh': mini ? 140 : 280, '100vh': mini ? 160 : 330 }[s.min_height] || (mini ? 140 : 260);
        var btnColour = s.button_color ? swatchValue(s.button_color, '') : '';
        var btnInk = btnColour ? (pricingInk(btnColour) || '#ffffff') : '';
        return '<div class="hp hp--x-' + s.text_alignment + ' hp--y-' + s.vertical_align + ' hp--ink-' + ink + ' hp--btn-' + s.button_style + (mini ? ' hp--mini' : '') + '" style="min-height:' + h + 'px;' +
                (btnColour ? '--hp-btn:' + escHtml(btnColour) + ';--hp-btn-ink:' + btnInk + ';' : '') + '">' +
            (image ? '<img class="hp-media" src="' + escHtml(image) + '" alt="" style="object-position:' + s.focal_x + '% ' + s.focal_y + '%">' : '') +
            (overlay ? '<span class="hp-overlay" style="background:' + escHtml(overlay) + '"></span>' : '') +
            '<span class="hp-inner">' +
                (c.eyebrow ? '<span class="hp-eyebrow">' + escHtml(c.eyebrow) + '</span>' : '') +
                '<span class="hp-title">' + escHtml(c.title || (mini ? 'Hero Banner' : 'Your headline')) + '</span>' +
                (c.subtitle ? '<span class="hp-sub">' + escHtml(c.subtitle) + '</span>' : '') +
                ((c.primary_button_text || c.secondary_button_text) ? '<span class="hp-actions">' +
                    (c.primary_button_text ? '<span class="hp-btn hp-btn--1">' + escHtml(c.primary_button_text) + '</span>' : '') +
                    (c.secondary_button_text ? '<span class="hp-btn hp-btn--2">' + escHtml(c.secondary_button_text) + '</span>' : '') +
                '</span>' : '') +
            '</span></div>';
    }

    function heroDialogContent() {
        return {
            eyebrow: $('#hero-eyebrow').val(),
            title: $('#hero-title').val(),
            subtitle: $('#hero-subtitle').val(),
            primary_button_text: $('#hero-btn1-text').val(),
            primary_button_url: $('#hero-btn1-url').val(),
            secondary_button_text: $('#hero-btn2-text').val(),
            secondary_button_url: $('#hero-btn2-url').val()
        };
    }

    function heroDialogSettings(base) {
        var overlay = $('#hero-overlay-style').val();
        return heroSettings($.extend({}, base, {
            min_height: $('#hero-height').val(),
            text_alignment: $('#hero-align').val(),
            vertical_align: $('#hero-valign').val(),
            overlay_style: overlay || null,
            overlay_color: $('#hero-overlay-color-text').val() || '',
            text_color_mode: $('#hero-ink').val(),
            focal_x: $('#hero-focal-x').val(),
            focal_y: $('#hero-focal-y').val(),
            mobile_background_image: $.trim($('#hero-mobile-image').val() || ''),
            heading_level: $('#hero-heading').val(),
            button_style: $('#hero-btn-style').val(),
            button_color: $('#hero-button-color-text').val() || ''
        }));
    }

    function drawHeroPreview() {
        var box = document.getElementById('hero-live-preview');
        if (!box) return;
        var base = $('#hero-live-preview').data('base') || {};
        var s = heroDialogSettings(base);
        var image = $.trim($('#block-bg-image').val() || '');
        box.innerHTML = heroPreviewHtml(heroDialogContent(), s, image, false);

        // The focal point only means something with a picture to put it on.
        $('#hero-focal-wrap').prop('hidden', !image);
        if (image) {
            $('#hero-focal-img').attr('src', image);
            $('#hero-focal-dot').css({ left: s.focal_x + '%', top: s.focal_y + '%' });
            $('#hero-focal-label').text(s.focal_x + '% across, ' + s.focal_y + '% down');
        }
        $('#hero-position .hero-pos').each(function () {
            $(this).toggleClass('active', $(this).data('x') === s.text_alignment && $(this).data('y') === s.vertical_align);
        });
        var custom = ['auto', '50vh', '80vh', '100vh'].indexOf(s.min_height) === -1;
        $('#hero-height-custom').val(custom ? s.min_height : '');
        // Only an old shade with no tile of its own needs saying.
        $('#hero-legacy-overlay').prop('hidden', s.overlay_style !== null || $('#hero-legacy-overlay').data('mapped') === 1);
        var auto = heroInk($.extend({}, s, { text_color_mode: 'auto' }), !!image);
        $('#hero-ink-auto-note').text('Automatic is ' + (auto === 'light' ? 'light words' : 'the theme\'s dark words') + ' for this banner.');
    }

    PageEditor.registerBlockType('hero', {
        icon: 'fa-flag',
        label: 'Hero Banner',
        defaults: {
            content: { eyebrow: '', title: '', subtitle: '', primary_button_text: '', primary_button_url: '', secondary_button_text: '', secondary_button_url: '' },
            settings: {
                background_overlay: 'rgba(0,0,0,0.4)', overlay_style: 'medium', overlay_color: '',
                text_alignment: 'center', vertical_align: 'center', min_height: '80vh',
                text_color_mode: 'auto', focal_x: 50, focal_y: 50, mobile_background_image: '',
                heading_level: 'auto', button_style: 'solid', button_color: ''
            }
        },
        renderPreview: function(block) {
            return heroPreviewHtml(block.content || {}, heroSettings(block.settings || {}), block.background_image || '', true);
        },
        renderEditor: function(block) {
            var c = block.content || {};
            var raw = block.settings || {};
            var s = heroSettings(raw);
            // An old hero's rgba overlay is shown as the strength it is.
            var overlayChoice = s.overlay_style !== null ? s.overlay_style : heroLegacyOverlay(raw.background_overlay || 'rgba(0,0,0,0.4)');
            var text = function (id, label, value, placeholder, extra) {
                return '<div class="pt-field"><label for="' + id + '">' + label + '</label><input type="text" class="form-control form-control-sm ' + (extra || '') + '" id="' + id + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(placeholder || '') + '"></div>';
            };
            var shade = function (kind) { return '<span class="vc-shape ho ho--' + kind + '"><b></b></span>'; };
            var heightArt = function (h) { return '<span class="vc-shape hh"><b style="height:' + h + 'px"></b></span>'; };
            var positions = '';
            ['top', 'center', 'bottom'].forEach(function (y) {
                ['left', 'center', 'right'].forEach(function (x) {
                    positions += '<button type="button" class="hero-pos" data-x="' + x + '" data-y="' + y + '" title="' + y + ' ' + x + '"><i></i><i></i></button>';
                });
            });
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="hero-live-preview" class="vc-preview hero-live-preview"></div>' +

                '<div class="vc-section-title">Words</div>' +
                '<div class="pt-grid mb-2">' +
                    '<div class="pt-field pt-field--wide">' + '<label for="hero-eyebrow">Small line above <small>— optional, e.g. New season · Since 2010</small></label><input type="text" class="form-control form-control-sm" id="hero-eyebrow" value="' + escHtml(c.eyebrow || '') + '"></div>' +
                    '<div class="pt-field pt-field--wide"><label for="hero-title">Headline</label><input type="text" class="form-control" id="hero-title" value="' + escHtml(c.title || '') + '" placeholder="e.g. Dive the Gulf of Thailand"></div>' +
                    '<div class="pt-field pt-field--wide"><label for="hero-subtitle">Text under it <small>— optional</small></label><textarea class="form-control form-control-sm" id="hero-subtitle" rows="2">' + escHtml(c.subtitle || '') + '</textarea></div>' +
                    text('hero-btn1-text', 'Main button', c.primary_button_text, 'e.g. Book a dive') +
                    text('hero-btn1-url', 'Main button link', c.primary_button_url, '/contact-us', 'vela-link-input') +
                    text('hero-btn2-text', 'Second button <small>— optional</small>', c.secondary_button_text, 'e.g. See courses') +
                    text('hero-btn2-url', 'Second button link', c.secondary_button_url, '/courses', 'vela-link-input') +
                '</div>' +

                '<div class="vc-section-title">Background picture</div>' +
                imageField('block-bg-image', 'Picture', block.background_image) +
                '<div id="hero-focal-wrap" class="mb-3" hidden>' +
                    '<label class="pg-label">Keep this point in frame <small class="text-muted">— click the picture; phones crop a wide banner hard</small></label>' +
                    '<div class="hero-focal" id="hero-focal"><img id="hero-focal-img" alt=""><span id="hero-focal-dot" class="hero-focal-dot"></span></div>' +
                    '<small class="text-muted" id="hero-focal-label"></small>' +
                    '<input type="hidden" id="hero-focal-x" value="' + s.focal_x + '"><input type="hidden" id="hero-focal-y" value="' + s.focal_y + '">' +
                '</div>' +
                imageField('hero-mobile-image', 'Picture for phones <small class="text-muted">— optional; a taller crop of the same scene works best</small>', s.mobile_background_image) +

                '<div class="vc-section-title">Shade over the picture <small>— so the words can be read</small></div>' +
                // Stays empty for an old hero until a tile is clicked, so opening
                // and saving one does not quietly restate its shade.
                '<input type="hidden" id="hero-overlay-style" value="' + (s.overlay_style || '') + '">' +
                carouselTiles('hero-overlay-style', overlayChoice || '', [
                    { value: 'none', label: 'None', art: shade('none') },
                    { value: 'light', label: 'Light', art: shade('light') },
                    { value: 'medium', label: 'Medium', art: shade('medium') },
                    { value: 'dark', label: 'Dark', art: shade('dark') },
                    { value: 'gradient_bottom', label: 'Fade from bottom', art: shade('gradient_bottom') },
                    { value: 'gradient_left', label: 'Fade from left', art: shade('gradient_left') }
                ], 'vela-tiles--6', 'hero-tile') +
                '<div class="alert alert-secondary py-1 px-2 mb-2 small" id="hero-legacy-overlay"' + (overlayChoice ? ' data-mapped="1"' : '') + '>This banner keeps its own shade (<code>' + escHtml(raw.background_overlay || '') + '</code>) until you pick one above.</div>' +
                '<details class="pricing-colours mb-3"' + (s.overlay_color ? ' open' : '') + '><summary class="vc-section-title" style="cursor:pointer;display:list-item;">Shade colour <small>— black unless you pick one</small></summary>' +
                    colourField('hero-overlay-color', 'Shade', s.overlay_color, 'hero') +
                '</details>' +

                '<div class="hero-two">' +
                    '<div><div class="vc-section-title">Where the words sit</div>' +
                        '<input type="hidden" id="hero-align" value="' + s.text_alignment + '"><input type="hidden" id="hero-valign" value="' + s.vertical_align + '">' +
                        '<div class="hero-position" id="hero-position">' + positions + '</div></div>' +
                    '<div><div class="vc-section-title">Height</div>' +
                        '<input type="hidden" id="hero-height" value="' + escHtml(s.min_height) + '">' +
                        carouselTiles('hero-height', s.min_height, [
                            { value: 'auto', label: 'Fits the words', art: heightArt(14) },
                            { value: '50vh', label: 'Half the screen', art: heightArt(22) },
                            { value: '80vh', label: 'Most of it', art: heightArt(32) },
                            { value: '100vh', label: 'Full screen', art: heightArt(40) }
                        ], 'vela-tiles--2', 'hero-tile') +
                        '<div class="d-flex align-items-center" style="gap:6px;"><small class="text-muted">or exactly</small><input type="text" class="form-control form-control-sm" id="hero-height-custom" placeholder="e.g. 600px" style="max-width:110px;"></div>' +
                    '</div>' +
                '</div>' +

                '<div class="vc-section-title mt-3">Words colour</div>' +
                '<input type="hidden" id="hero-ink" value="' + s.text_color_mode + '">' +
                carouselTiles('hero-ink', s.text_color_mode, [
                    { value: 'auto', label: 'Automatic', art: '<span class="vc-shape hi hi--auto"><b>Aa</b><b>Aa</b></span>' },
                    { value: 'light', label: 'Light', art: '<span class="vc-shape hi hi--light"><b>Aa</b></span>' },
                    { value: 'dark', label: 'Dark', art: '<span class="vc-shape hi hi--dark"><b>Aa</b></span>' }
                ], 'vela-tiles--3', 'hero-tile') +
                '<small class="text-muted d-block mb-3" id="hero-ink-auto-note"></small>' +

                '<div class="vc-section-title">Buttons</div>' +
                '<input type="hidden" id="hero-btn-style" value="' + s.button_style + '">' +
                carouselTiles('hero-btn-style', s.button_style, [
                    { value: 'solid', label: 'Solid', art: '<span class="vc-shape hb hb--solid"><b></b><b></b></span>' },
                    { value: 'pill', label: 'Rounded', art: '<span class="vc-shape hb hb--pill"><b></b><b></b></span>' },
                    { value: 'outline', label: 'Outline', art: '<span class="vc-shape hb hb--outline"><b></b><b></b></span>' }
                ], 'vela-tiles--3', 'hero-tile') +
                '<details class="pricing-colours mb-3"' + (s.button_color ? ' open' : '') + '><summary class="vc-section-title" style="cursor:pointer;display:list-item;">Main button colour <small>— the theme accent unless you pick one; its text colour is worked out to stay readable</small></summary>' +
                    colourField('hero-button-color', 'Main button', s.button_color, 'hero') +
                '</details>' +

                '<div class="vc-section-title">Headline level <small>— for search engines and screen readers</small></div>' +
                '<input type="hidden" id="hero-heading" value="' + s.heading_level + '">' +
                carouselTiles('hero-heading', s.heading_level, [
                    { value: 'auto', label: 'Automatic · page heading if first', art: '<span class="vc-shape hl"><b>H1</b>/<b>H2</b></span>' },
                    { value: 'h1', label: 'Page heading · H1', art: '<span class="vc-shape hl"><b>H1</b></span>' },
                    { value: 'h2', label: 'Section heading · H2', art: '<span class="vc-shape hl"><b>H2</b></span>' }
                ], 'vela-tiles--3', 'hero-tile');
        },
        initEditor: function(block) {
            $('#hero-live-preview').data('base', (block && block.settings) || {});
            var changed = function () { _blockEditTouched = true; drawHeroPreview(); };

            $(document).off('click.hero').on('click.hero', '.hero-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.hero-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                changed();
            }).on('click.hero', '.hero-pos', function () {
                $('#hero-align').val($(this).data('x'));
                $('#hero-valign').val($(this).data('y'));
                changed();
            }).on('click.hero', '#hero-focal', function (e) {
                var r = this.getBoundingClientRect();
                $('#hero-focal-x').val(Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * 100));
                $('#hero-focal-y').val(Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * 100));
                changed();
            });

            $(document).off('input.hero change.hero')
                .on('input.hero change.hero', '#hero-eyebrow, #hero-title, #hero-subtitle, #hero-btn1-text, #hero-btn2-text, #block-bg-image, #hero-mobile-image', changed)
                .on('input.hero', '#hero-height-custom', function () {
                    var v = $.trim($(this).val()).toLowerCase();
                    if (!/^[0-9]{1,4}(\.[0-9]+)?(px|vh|svh|dvh|lvh|rem|em)$/.test(v)) return;
                    $('#hero-height').val(v);
                    $('.hero-tile[data-input="hero-height"]').removeClass('active').attr('aria-pressed', 'false');
                    _blockEditTouched = true;
                    // Redraw without overwriting the box being typed in.
                    var keep = this.value; drawHeroPreview(); this.value = keep;
                });
            bindColourFields('hero', changed);
            drawHeroPreview();
        },
        collectData: function(block) {
            var s = heroDialogSettings(block.settings || {});
            var settings = $.extend({}, block.settings, s);
            // Chosen: the overlay is overlay_style from now on. Not chosen: the
            // old free colour stays exactly as it was.
            if (s.overlay_style === null) delete settings.overlay_style;
            return {
                content: $.extend({}, block.content, heroDialogContent()),
                settings: settings
            };
        }
    });

    // --- Call to action --------------------------------------------------
    //
    // The dialog had no box for the note the page shows under the buttons, and
    // saved its content from scratch — so opening a call to action that had
    // one and pressing Save deleted it. It keeps what it does not edit now,
    // and draws the strip as it goes. Services\Blocks\Cta is the page's side.

    function ctaSettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        return {
            text_alignment: one(s.text_alignment, ['center', 'left', 'right']),
            layout: one(s.layout, ['stacked', 'split', 'card']),
            size: one(s.size, ['normal', 'compact', 'large']),
            background: s.background || '',
            button_style: one(s.button_style, ['solid', 'pill', 'outline']),
            button_color: s.button_color || ''
        };
    }

    // The same rule as Cta::heading(): everything escaped, bare emphasis back.
    function ctaHeadingHtml(heading) {
        var bare = String(heading || '').replace(/<(\/?)(em|strong|i|b)\b[^>]*>/gi, '<$1$2>');
        return escHtml(bare).replace(/&lt;(\/?)(em|strong|i|b)&gt;/gi, '<$1$2>');
    }

    function ctaPreviewHtml(c, s, mini) {
        var bg = s.background ? swatchValue(s.background, '') : '';
        var pairs = { 'token:accent': 'token:accent-ink', 'token:band': 'token:band-ink' };
        var ink = bg ? (pairs[s.background] ? swatchValue(pairs[s.background], '#ffffff') : (s.background.indexOf('token:') === 0 ? swatchValue('token:ink', '#1f2937') : (pricingInk(bg) || '#1f2937'))) : '';
        var btn = s.button_color ? swatchValue(s.button_color, '') : '';
        var btnInk = btn ? (pricingInk(btn) || '#ffffff') : '';
        var vars = (bg ? '--cp-bg:' + bg + ';--cp-ink:' + ink + ';' : '') + (btn ? '--cp-btn:' + btn + ';--cp-btn-ink:' + btnInk + ';' : '');
        var buttons = (c.primary_button_text || c.secondary_button_text)
            ? '<span class="cp-actions">' +
                (c.primary_button_text ? '<span class="cp-btn cp-btn--1">' + escHtml(c.primary_button_text) + '</span>' : '') +
                (c.secondary_button_text ? '<span class="cp-btn cp-btn--2">' + escHtml(c.secondary_button_text) + '</span>' : '') +
              '</span>' : '';
        return '<div class="cp cp--' + s.layout + ' cp--' + s.size + ' cp--align-' + s.text_alignment + ' cp--btn-' + s.button_style + (bg ? ' has-bg' : '') + (s.background === 'token:accent' ? ' is-accent-bg' : '') + (btn ? ' has-btn' : '') + (mini ? ' cp--mini' : '') + '" style="' + vars + '">' +
            '<span class="cp-inner">' +
                '<span class="cp-words">' +
                    '<span class="cp-heading">' + (c.heading ? ctaHeadingHtml(c.heading) : (mini ? 'Call to Action' : 'Your heading')) + '</span>' +
                    (c.description ? '<span class="cp-desc">' + escHtml(c.description) + '</span>' : '') +
                '</span>' +
                ((buttons || c.note) ? '<span class="cp-side">' + buttons + (c.note ? '<span class="cp-note">' + escHtml(c.note) + '</span>' : '') + '</span>' : '') +
            '</span></div>';
    }

    function ctaDialogContent() {
        return {
            heading: $('#cta-heading').val(),
            description: $('#cta-description').val(),
            note: $('#cta-note').val(),
            primary_button_text: $('#cta-btn1-text').val(),
            primary_button_url: $('#cta-btn1-url').val(),
            secondary_button_text: $('#cta-btn2-text').val(),
            secondary_button_url: $('#cta-btn2-url').val()
        };
    }

    function ctaDialogSettings() {
        return ctaSettings({
            text_alignment: $('#cta-align').val(),
            layout: $('#cta-layout').val(),
            size: $('#cta-size').val(),
            background: $('#cta-background-text').val() || '',
            button_style: $('#cta-btn-style').val(),
            button_color: $('#cta-button-color-text').val() || ''
        });
    }

    function drawCtaPreview() {
        var box = document.getElementById('cta-live-preview');
        if (!box) return;
        var s = ctaDialogSettings();
        box.innerHTML = ctaPreviewHtml(ctaDialogContent(), s, false);
        $('.cta-bg-tile').each(function () {
            var on = String($(this).data('value')) === s.background;
            $(this).toggleClass('active', on).attr('aria-pressed', on ? 'true' : 'false');
        });
    }

    PageEditor.registerBlockType('cta', {
        icon: 'fa-bullhorn',
        label: 'Call to Action',
        defaults: {
            content: { heading: '', description: '', note: '', primary_button_text: '', primary_button_url: '', secondary_button_text: '', secondary_button_url: '' },
            settings: { text_alignment: 'center', layout: 'stacked', size: 'normal', background: '', button_style: 'solid', button_color: '' }
        },
        renderPreview: function(block) {
            return ctaPreviewHtml(block.content || {}, ctaSettings(block.settings || {}), true);
        },
        renderEditor: function(block) {
            var c = block.content || {};
            var s = ctaSettings(block.settings || {});
            var text = function (id, label, value, placeholder, extra) {
                return '<div class="pt-field"><label for="' + id + '">' + label + '</label><input type="text" class="form-control form-control-sm ' + (extra || '') + '" id="' + id + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(placeholder || '') + '"></div>';
            };
            var layoutArt = {
                stacked: '<span class="vc-shape ca ca--stacked"><b class="h"></b><b class="t"></b><b class="btn"></b></span>',
                split: '<span class="vc-shape ca ca--split"><span><b class="h"></b><b class="t"></b></span><b class="btn"></b></span>',
                card: '<span class="vc-shape ca ca--card"><span><b class="h"></b><b class="t"></b><b class="btn"></b></span></span>'
            };
            var sizeArt = function (n) { return '<span class="vc-shape cs"><b style="height:' + n + 'px"></b></span>'; };
            var bgTile = function (value, label, swatch) {
                var on = value === s.background;
                return '<button type="button" class="vela-tile cta-bg-tile' + (on ? ' active' : '') + '" aria-pressed="' + on + '" data-value="' + escHtml(value) + '">' +
                    '<span class="vc-shape cb" style="' + swatch + '"><b></b></span><span class="vela-tile-label">' + label + '</span></button>';
            };
            var tokenSwatch = function (token, fallback) { return 'background:' + escHtml(swatchValue(token, fallback)) + ';'; };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="cta-live-preview" class="vc-preview cta-live-preview"></div>' +

                '<div class="vc-section-title">Words</div>' +
                '<div class="pt-grid mb-2">' +
                    '<div class="pt-field pt-field--wide"><label for="cta-heading">Heading <small>— select a word and press I or B to lean or bold it</small></label>' +
                        '<div class="input-group input-group-sm"><input type="text" class="form-control" id="cta-heading" value="' + escHtml(c.heading || '') + '" placeholder="e.g. Ready for your first dive?">' +
                        '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary cta-wrap" data-tag="em" title="Italic"><i class="fas fa-italic"></i></button>' +
                        '<button type="button" class="btn btn-outline-secondary cta-wrap" data-tag="strong" title="Bold"><i class="fas fa-bold"></i></button></div></div></div>' +
                    '<div class="pt-field pt-field--wide"><label for="cta-description">Text under it <small>— optional</small></label><textarea class="form-control form-control-sm" id="cta-description" rows="2">' + escHtml(c.description || '') + '</textarea></div>' +
                    text('cta-btn1-text', 'Main button', c.primary_button_text, 'e.g. Book now') +
                    text('cta-btn1-url', 'Main button link', c.primary_button_url, '/contact-us', 'vela-link-input') +
                    text('cta-btn2-text', 'Second button <small>— optional</small>', c.secondary_button_text, 'e.g. See prices') +
                    text('cta-btn2-url', 'Second button link', c.secondary_button_url, '/pricing', 'vela-link-input') +
                    '<div class="pt-field pt-field--wide">' + '<label for="cta-note">Small print under the buttons <small>— optional, e.g. No card needed · Cancel any time</small></label><input type="text" class="form-control form-control-sm" id="cta-note" value="' + escHtml(c.note || '') + '"></div>' +
                '</div>' +

                '<div class="vc-section-title">Layout</div>' +
                '<input type="hidden" id="cta-layout" value="' + s.layout + '">' +
                carouselTiles('cta-layout', s.layout, [
                    { value: 'stacked', label: 'One column', art: layoutArt.stacked },
                    { value: 'split', label: 'Words left · buttons right', art: layoutArt.split },
                    { value: 'card', label: 'Raised card', art: layoutArt.card }
                ], 'vela-tiles--3', 'cta-tile') +

                '<div class="vc-section-title">Background <small>— the text colour is chosen to stay readable</small></div>' +
                '<div class="vela-tiles vela-tiles--4 mb-2">' +
                    bgTile('', 'Theme\'s own', 'background:repeating-linear-gradient(45deg,#f3f4f6 0 6px,#fff 6px 12px);') +
                    bgTile('token:band', 'Band', tokenSwatch('token:band', '#1a1a1a')) +
                    bgTile('token:accent', 'Accent', tokenSwatch('token:accent', '#2563eb')) +
                    bgTile('token:surface', 'Soft', tokenSwatch('token:surface', '#f9fafb')) +
                '</div>' +
                '<details class="pricing-colours mb-3" id="cta-bg-custom"' + (s.background && ['token:band', 'token:accent', 'token:surface'].indexOf(s.background) === -1 ? ' open' : '') + '><summary class="vc-section-title" style="cursor:pointer;display:list-item;">Another colour</summary>' +
                    colourField('cta-background', 'Background', s.background, 'cta') +
                '</details>' +

                '<div class="hero-two">' +
                    '<div><div class="vc-section-title">Alignment</div>' +
                        '<input type="hidden" id="cta-align" value="' + s.text_alignment + '">' +
                        carouselTiles('cta-align', s.text_alignment, [
                            { value: 'left', label: 'Left', art: '<span class="vc-shape cal cal--left"><b></b><b></b></span>' },
                            { value: 'center', label: 'Centre', art: '<span class="vc-shape cal cal--center"><b></b><b></b></span>' },
                            { value: 'right', label: 'Right', art: '<span class="vc-shape cal cal--right"><b></b><b></b></span>' }
                        ], 'vela-tiles--3', 'cta-tile') + '</div>' +
                    '<div><div class="vc-section-title">Size</div>' +
                        '<input type="hidden" id="cta-size" value="' + s.size + '">' +
                        carouselTiles('cta-size', s.size, [
                            { value: 'compact', label: 'Compact', art: sizeArt(16) },
                            { value: 'normal', label: 'Normal', art: sizeArt(26) },
                            { value: 'large', label: 'Large', art: sizeArt(38) }
                        ], 'vela-tiles--3', 'cta-tile') + '</div>' +
                '</div>' +

                '<div class="vc-section-title mt-2">Buttons</div>' +
                '<input type="hidden" id="cta-btn-style" value="' + s.button_style + '">' +
                carouselTiles('cta-btn-style', s.button_style, [
                    { value: 'solid', label: 'Solid', art: '<span class="vc-shape hb hb--solid"><b></b><b></b></span>' },
                    { value: 'pill', label: 'Rounded', art: '<span class="vc-shape hb hb--pill"><b></b><b></b></span>' },
                    { value: 'outline', label: 'Outline', art: '<span class="vc-shape hb hb--outline"><b></b><b></b></span>' }
                ], 'vela-tiles--3', 'cta-tile') +
                '<details class="pricing-colours mb-3"' + (s.button_color ? ' open' : '') + '><summary class="vc-section-title" style="cursor:pointer;display:list-item;">Main button colour <small>— the theme accent unless you pick one. The second button always takes the text colour, so it stays readable on any background.</small></summary>' +
                    colourField('cta-button-color', 'Main button', s.button_color, 'cta') +
                '</details>';
        },
        initEditor: function() {
            var changed = function () { _blockEditTouched = true; drawCtaPreview(); };
            $(document).off('click.cta').on('click.cta', '.cta-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.cta-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                changed();
            }).on('click.cta', '.cta-bg-tile', function () {
                var v = String($(this).data('value'));
                $('#cta-background-text').val(v);
                $('#cta-background').val(swatchValue(v, '#ffffff'));
                $('#cta-bg-custom .vela-token-chip').removeClass('is-on');
                changed();
            }).on('click.cta', '.cta-wrap', function () {
                // Wrap the selected words, or the whole heading when nothing is
                // selected; pressing it on an already wrapped selection unwraps.
                var input = document.getElementById('cta-heading');
                var tag = $(this).data('tag');
                var v = input.value, a = input.selectionStart, b = input.selectionEnd;
                if (a === b) { a = 0; b = v.length; }
                var picked = v.slice(a, b);
                var open = '<' + tag + '>', close = '</' + tag + '>';
                var wrapped = picked.indexOf(open) === 0 && picked.lastIndexOf(close) === picked.length - close.length
                    ? picked.slice(open.length, picked.length - close.length)
                    : open + picked + close;
                input.value = v.slice(0, a) + wrapped + v.slice(b);
                input.focus();
                input.setSelectionRange(a, a + wrapped.length);
                changed();
            });
            $(document).off('input.cta change.cta')
                .on('input.cta change.cta', '#cta-heading, #cta-description, #cta-note, #cta-btn1-text, #cta-btn2-text', changed);
            bindColourFields('cta', changed);
            drawCtaPreview();
        },
        collectData: function(block) {
            // Kept, not rebuilt: a key this dialog does not show survives a save.
            return {
                content: $.extend({}, block.content, ctaDialogContent()),
                settings: $.extend({}, block.settings, ctaDialogSettings())
            };
        }
    });

    // --- App download -----------------------------------------------------
    //
    // Was a plain form of heading, description and alignment, and its badges
    // came only from Settings. It is drawn as it goes now, can carry a picture
    // of the app, and a page can link a store of its own.
    // Services\Blocks\AppDownload is the page's side.

    function appDownloadSettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        return {
            text_alignment: one(s.text_alignment, ['center', 'left', 'right']),
            layout: one(s.layout, ['stacked', 'split', 'card']),
            size: one(s.size, ['normal', 'compact', 'large']),
            background: s.background || '',
            badge_style: one(s.badge_style, ['dark', 'light', 'outline']),
            image_side: one(s.image_side, ['right', 'left'])
        };
    }

    // The same rule as AppDownload::links(): a block's own link must be a web
    // address, and an empty one falls back to Settings → Native App.
    function appDownloadOwnLink(value) {
        return /^https?:\/\/[^\s"<>]+$/i.test($.trim(value || ''));
    }

    function appDownloadStatus(c) {
        var cfg = (window.PageEditorConfig && window.PageEditorConfig.appStore) || {};
        var link = cfg.settingsUrl ? '<a href="' + escHtml(cfg.settingsUrl) + '" target="_blank">Settings → Native App</a>' : 'Settings → Native App';
        var stores = [
            { name: 'App Store', own: appDownloadOwnLink(c.ios_url), site: !!cfg.ios },
            { name: 'Google Play', own: appDownloadOwnLink(c.android_url), site: !!cfg.android }
        ].filter(function (st) { return st.own || st.site; });
        if (!stores.length) {
            return {
                level: 'warn', ios: false, android: false,
                short: '<i class="fas fa-exclamation-triangle"></i> Hidden on the page — no store link',
                long: '<strong>Visitors see nothing yet.</strong> Add a store link below, or set the site\'s links in ' + link + '.'
            };
        }
        var said = stores.map(function (st) { return st.name + (st.own ? ' (this block\'s link)' : ' (from Settings)'); });
        return {
            level: 'ok',
            ios: stores.some(function (st) { return st.name === 'App Store'; }),
            android: stores.some(function (st) { return st.name === 'Google Play'; }),
            short: '<i class="fas fa-check"></i> Shows ' + stores.map(function (st) { return st.name; }).join(' and '),
            long: 'Shows ' + said.join(' and ') + '. The site\'s links are set in ' + link + '.'
        };
    }

    function appDownloadPreviewHtml(c, s, mini) {
        var status = appDownloadStatus(c);
        var bg = s.background ? swatchValue(s.background, '') : '';
        var pairs = { 'token:accent': 'token:accent-ink', 'token:band': 'token:band-ink' };
        var ink = bg ? (pairs[s.background] ? swatchValue(pairs[s.background], '#ffffff') : (s.background.indexOf('token:') === 0 ? swatchValue('token:ink', '#1f2937') : (pricingInk(bg) || '#1f2937'))) : '';
        var image = $.trim(c.image || '');
        var badge = function (kind, small, big) {
            return '<span class="ap-badge"><i class="' + kind + '"></i><span><small>' + small + '</small>' + big + '</span></span>';
        };
        // A store with no link is not drawn on the page; the preview shows it
        // faded so the look can still be judged.
        var badges = '<span class="ap-badges">' +
            (status.ios || !status.android ? '<span class="' + (status.ios ? '' : 'ap-off') + '">' + badge('fab fa-apple', 'Download on the', 'App Store') + '</span>' : '') +
            (status.android || !status.ios ? '<span class="' + (status.android ? '' : 'ap-off') + '">' + badge('fab fa-google-play', 'Get it on', 'Google Play') + '</span>' : '') +
            '</span>';
        var cls = 'ap ap--' + s.layout + ' ap--' + s.size + ' ap--align-' + s.text_alignment + ' ap--badge-' + s.badge_style +
            (bg ? ' has-bg' : '') + (image ? ' has-image ap--image-' + s.image_side : '') + (mini ? ' ap--mini' : '');
        return '<div class="' + cls + '" style="' + (bg ? '--ap-bg:' + bg + ';--ap-ink:' + ink + ';' : '') + '">' +
            '<span class="ap-inner">' +
                '<span class="ap-copy">' +
                    '<span class="ap-words">' +
                        (c.eyebrow ? '<span class="ap-eyebrow">' + escHtml(c.eyebrow) + '</span>' : '') +
                        '<span class="ap-heading">' + (c.heading ? escHtml(c.heading) : (mini ? 'App Download' : 'Your heading')) + '</span>' +
                        (c.description ? '<span class="ap-desc">' + escHtml(c.description) + '</span>' : '') +
                    '</span>' +
                    '<span class="ap-side">' + badges + (c.note ? '<span class="ap-note">' + escHtml(c.note) + '</span>' : '') + '</span>' +
                '</span>' +
                (image ? '<span class="ap-media"><img src="' + escHtml(image) + '" alt=""></span>' : '') +
            '</span></div>' +
            // The dialog says it in full above its form.
            (mini ? '<div class="vela-field-status vela-field-status--' + status.level + '">' + status.short + '</div>' : '');
    }

    function appDownloadDialogContent() {
        return {
            eyebrow: $('#app-eyebrow').val(),
            heading: $('#app-heading').val(),
            description: $('#app-description').val(),
            note: $('#app-note').val(),
            image: $('#app-image').val(),
            image_alt: $('#app-image-alt').val(),
            ios_url: $.trim($('#app-ios-url').val() || ''),
            android_url: $.trim($('#app-android-url').val() || '')
        };
    }

    function appDownloadDialogSettings() {
        return appDownloadSettings({
            text_alignment: $('#app-align').val(),
            layout: $('#app-layout').val(),
            size: $('#app-size').val(),
            background: $('#app-background-text').val() || '',
            badge_style: $('#app-badge-style').val(),
            image_side: $('#app-image-side').val()
        });
    }

    function drawAppDownloadPreview() {
        var box = document.getElementById('app-live-preview');
        if (!box) return;
        var c = appDownloadDialogContent();
        var s = appDownloadDialogSettings();
        box.innerHTML = appDownloadPreviewHtml(c, s, false);
        var status = appDownloadStatus(c);
        $('#app-status').attr('class', 'alert alert-' + (status.level === 'ok' ? 'success' : 'warning') + ' py-2 px-3 mb-2')
            // One span: the admin's .alert lays its children out with a gap.
            .html('<span>' + status.long + '</span>');
        ['ios', 'android'].forEach(function (store) {
            var v = $.trim($('#app-' + store + '-url').val() || '');
            var bad = v !== '' && !appDownloadOwnLink(v);
            $('#app-' + store + '-url').toggleClass('is-invalid', bad).siblings('.app-link-invalid').prop('hidden', !bad);
        });
        $('.app-bg-tile').each(function () {
            var on = String($(this).data('value')) === s.background;
            $(this).toggleClass('active', on).attr('aria-pressed', on ? 'true' : 'false');
        });
        $('#app-image-side-wrap').prop('hidden', !$.trim(c.image || '') || s.layout === 'stacked');
        $('#app-example').prop('hidden', !!(c.heading || c.description || c.eyebrow || c.note));
    }

    PageEditor.registerBlockType('app_download', {
        icon: 'fa-download',
        label: 'App Download',
        defaults: {
            content: { eyebrow: '', heading: '', description: '', note: '', image: '', image_alt: '', ios_url: '', android_url: '' },
            settings: { text_alignment: 'center', layout: 'stacked', size: 'normal', background: '', badge_style: 'dark', image_side: 'right' }
        },
        renderPreview: function(block) {
            return appDownloadPreviewHtml(block.content || {}, appDownloadSettings(block.settings || {}), true);
        },
        renderEditor: function(block) {
            var c = block.content || {};
            var s = appDownloadSettings(block.settings || {});
            var cfg = (window.PageEditorConfig && window.PageEditorConfig.appStore) || {};
            var text = function (id, label, value, placeholder, wide) {
                return '<div class="pt-field' + (wide ? ' pt-field--wide' : '') + '"><label for="' + id + '">' + label + '</label><input type="text" class="form-control form-control-sm" id="' + id + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(placeholder || '') + '"></div>';
            };
            var storeField = function (id, label, value, site, example) {
                return '<div class="pt-field"><label for="' + id + '">' + label + '</label>' +
                    '<input type="url" class="form-control form-control-sm" id="' + id + '" value="' + escHtml(value || '') + '" placeholder="' + escHtml(site ? 'From Settings: ' + site : 'e.g. ' + example) + '">' +
                    '<small class="text-danger app-link-invalid" hidden>A store link starts with https:// — this one is not used.</small></div>';
            };
            var layoutArt = {
                stacked: '<span class="vc-shape ad ad--stacked"><span><b class="h"></b><b class="t"></b><span class="bd"><b></b><b></b></span></span></span>',
                split: '<span class="vc-shape ad ad--split"><span><b class="h"></b><b class="t"></b><span class="bd"><b></b><b></b></span></span><i class="ph"></i></span>',
                card: '<span class="vc-shape ad ad--card"><span><b class="h"></b><b class="t"></b><span class="bd"><b></b><b></b></span></span></span>'
            };
            var badgeArt = function (kind) { return '<span class="vc-shape abd abd--' + kind + '"><b></b><b></b></span>'; };
            var sizeArt = function (n) { return '<span class="vc-shape cs"><b style="height:' + n + 'px"></b></span>'; };
            var bgTile = function (value, label, swatch) {
                var on = value === s.background;
                return '<button type="button" class="vela-tile app-bg-tile' + (on ? ' active' : '') + '" aria-pressed="' + on + '" data-value="' + escHtml(value) + '">' +
                    '<span class="vc-shape cb" style="' + swatch + '"><b></b></span><span class="vela-tile-label">' + label + '</span></button>';
            };
            var tokenSwatch = function (token, fallback) { return 'background:' + escHtml(swatchValue(token, fallback)) + ';'; };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="app-live-preview" class="vc-preview app-live-preview"></div>' +
                '<div id="app-status" class="alert py-2 px-3 mb-2" style="font-size:.85rem;"></div>' +
                '<button type="button" class="btn btn-sm btn-outline-info mb-2" id="app-example" hidden><i class="fas fa-magic mr-1"></i> Start from an example</button>' +

                '<div class="vc-section-title">Words</div>' +
                '<div class="pt-grid mb-2">' +
                    text('app-eyebrow', 'Small line above <small>— optional, e.g. New · Free on iPhone and Android</small>', c.eyebrow, '', true) +
                    text('app-heading', 'Heading', c.heading, 'e.g. Take us with you', true) +
                    '<div class="pt-field pt-field--wide"><label for="app-description">Text under it <small>— optional</small></label><textarea class="form-control form-control-sm" id="app-description" rows="2">' + escHtml(c.description || '') + '</textarea></div>' +
                    text('app-note', 'Small print under the badges <small>— optional, e.g. Free · No ads</small>', c.note, '', true) +
                '</div>' +

                '<div class="vc-section-title">Store links <small>— leave empty to use the site\'s links from Settings</small></div>' +
                '<div class="pt-grid mb-2">' +
                    storeField('app-ios-url', '<i class="fab fa-apple mr-1"></i> App Store', c.ios_url, cfg.iosUrl, 'https://apps.apple.com/app/id123456789') +
                    storeField('app-android-url', '<i class="fab fa-google-play mr-1"></i> Google Play', c.android_url, cfg.androidUrl, 'https://play.google.com/store/apps/details?id=com.example') +
                '</div>' +

                '<div class="vc-section-title">Picture of the app <small>— optional; a phone screenshot works best</small></div>' +
                imageField('app-image', 'Picture', c.image) +
                '<div class="pt-grid mb-2">' + text('app-image-alt', 'Describe the picture <small>— for screen readers</small>', c.image_alt, 'e.g. The booking screen of the app', true) + '</div>' +

                '<div class="vc-section-title">Layout</div>' +
                '<input type="hidden" id="app-layout" value="' + s.layout + '">' +
                carouselTiles('app-layout', s.layout, [
                    { value: 'stacked', label: 'One column', art: layoutArt.stacked },
                    { value: 'split', label: 'Side by side', art: layoutArt.split },
                    { value: 'card', label: 'Raised card', art: layoutArt.card }
                ], 'vela-tiles--3', 'app-tile') +
                '<div id="app-image-side-wrap" hidden>' +
                    '<div class="vc-section-title">Picture on the</div>' +
                    '<input type="hidden" id="app-image-side" value="' + s.image_side + '">' +
                    carouselTiles('app-image-side', s.image_side, [
                        { value: 'left', label: 'Left', art: '<span class="vc-shape ad ad--split ad--flip"><span><b class="h"></b><b class="t"></b></span><i class="ph"></i></span>' },
                        { value: 'right', label: 'Right', art: '<span class="vc-shape ad ad--split"><span><b class="h"></b><b class="t"></b></span><i class="ph"></i></span>' }
                    ], 'vela-tiles--2', 'app-tile') +
                '</div>' +

                '<div class="vc-section-title">Background <small>— the text colour is chosen to stay readable</small></div>' +
                '<div class="vela-tiles vela-tiles--4 mb-2">' +
                    bgTile('', 'Theme\'s own', 'background:repeating-linear-gradient(45deg,#f3f4f6 0 6px,#fff 6px 12px);') +
                    bgTile('token:band', 'Band', tokenSwatch('token:band', '#1a1a1a')) +
                    bgTile('token:accent', 'Accent', tokenSwatch('token:accent', '#2563eb')) +
                    bgTile('token:surface', 'Soft', tokenSwatch('token:surface', '#f9fafb')) +
                '</div>' +
                '<details class="pricing-colours mb-3" id="app-bg-custom"' + (s.background && ['token:band', 'token:accent', 'token:surface'].indexOf(s.background) === -1 ? ' open' : '') + '><summary class="vc-section-title" style="cursor:pointer;display:list-item;">Another colour</summary>' +
                    colourField('app-background', 'Background', s.background, 'app') +
                '</details>' +

                '<div class="vc-section-title">Badges</div>' +
                '<input type="hidden" id="app-badge-style" value="' + s.badge_style + '">' +
                carouselTiles('app-badge-style', s.badge_style, [
                    { value: 'dark', label: 'Black', art: badgeArt('dark') },
                    { value: 'light', label: 'White', art: badgeArt('light') },
                    { value: 'outline', label: 'Outline', art: badgeArt('outline') }
                ], 'vela-tiles--3', 'app-tile') +

                '<div class="hero-two">' +
                    '<div><div class="vc-section-title">Alignment</div>' +
                        '<input type="hidden" id="app-align" value="' + s.text_alignment + '">' +
                        carouselTiles('app-align', s.text_alignment, [
                            { value: 'left', label: 'Left', art: '<span class="vc-shape cal cal--left"><b></b><b></b></span>' },
                            { value: 'center', label: 'Centre', art: '<span class="vc-shape cal cal--center"><b></b><b></b></span>' },
                            { value: 'right', label: 'Right', art: '<span class="vc-shape cal cal--right"><b></b><b></b></span>' }
                        ], 'vela-tiles--3', 'app-tile') + '</div>' +
                    '<div><div class="vc-section-title">Size</div>' +
                        '<input type="hidden" id="app-size" value="' + s.size + '">' +
                        carouselTiles('app-size', s.size, [
                            { value: 'compact', label: 'Compact', art: sizeArt(16) },
                            { value: 'normal', label: 'Normal', art: sizeArt(26) },
                            { value: 'large', label: 'Large', art: sizeArt(38) }
                        ], 'vela-tiles--3', 'app-tile') + '</div>' +
                '</div>';
        },
        initEditor: function() {
            var changed = function () { _blockEditTouched = true; drawAppDownloadPreview(); };
            $(document).off('click.appdl').on('click.appdl', '.app-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.app-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                changed();
            }).on('click.appdl', '.app-bg-tile', function () {
                var v = String($(this).data('value'));
                $('#app-background-text').val(v);
                $('#app-background').val(swatchValue(v, '#ffffff'));
                $('#app-bg-custom .vela-token-chip').removeClass('is-on');
                changed();
            }).on('click.appdl', '#app-example', function () {
                $('#app-eyebrow').val('New');
                $('#app-heading').val('Take us with you');
                $('#app-description').val('Book, check your plans and get reminders — all from your phone.');
                $('#app-note').val('Free · iPhone and Android');
                changed();
            });
            $(document).off('input.appdl change.appdl')
                .on('input.appdl change.appdl', '#app-eyebrow, #app-heading, #app-description, #app-note, #app-image, #app-image-alt, #app-ios-url, #app-android-url', changed);
            bindColourFields('app', changed);
            drawAppDownloadPreview();
        },
        collectData: function(block) {
            // Kept, not rebuilt: a key this dialog does not show survives a save.
            return {
                content: $.extend({}, block.content, appDownloadDialogContent()),
                settings: $.extend({}, block.settings, appDownloadDialogSettings())
            };
        }
    });

    // --- Code snippet -----------------------------------------------------
    //
    // Was a plain form: a code box, two text fields and three selects, with
    // nothing to show what the snippet would look like. Services\Blocks\Code
    // is the page's side, and holds the list of languages.

    var CODE_LANGUAGES = [
        ['text', 'Plain text'], ['bash', 'Shell'], ['php', 'PHP'], ['js', 'JavaScript'],
        ['ts', 'TypeScript'], ['json', 'JSON'], ['html', 'HTML'], ['xml', 'XML'],
        ['css', 'CSS'], ['scss', 'SCSS'], ['sql', 'SQL'], ['yaml', 'YAML'],
        ['python', 'Python'], ['go', 'Go'], ['java', 'Java'], ['ruby', 'Ruby'],
        ['markdown', 'Markdown'], ['diff', 'Diff']
    ];
    var CODE_LINES = { full: 0, medium: 16, short: 8 };
    var CODE_EXAMPLE = 'npm install\nnpm run build\n\n# Then start the site\nphp artisan serve';

    function codeSettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        var on = function (key, fallback) { return s[key] === undefined ? fallback : !!s[key]; };
        return {
            language: CODE_LANGUAGES.some(function (l) { return l[0] === s.language; }) ? s.language : 'bash',
            theme: one(s.theme, ['dark', 'light']),
            show_copy: on('show_copy', true),
            line_numbers: on('line_numbers', false),
            wrap: on('wrap', false),
            max_height: one(s.max_height, ['full', 'medium', 'short'])
        };
    }

    function codeLanguageLabel(value) {
        var found = CODE_LANGUAGES.filter(function (l) { return l[0] === value; })[0];
        return found ? found[1] : value;
    }

    function codePreviewHtml(c, s, mini) {
        var code = String(c.code || '');
        var lines = code === '' ? [] : code.replace(/\n+$/, '').split('\n');
        var limit = mini ? 4 : (CODE_LINES[s.max_height] || lines.length);
        var shown = lines.slice(0, limit);
        var numbers = s.line_numbers && !s.wrap;
        var head = (c.filename || codeLanguageLabel(s.language));
        return '<div class="cdp cdp--' + s.theme + (s.wrap ? ' cdp--wrap' : '') + (mini ? ' cdp--mini' : '') + '">' +
            '<div class="cdp-head"><span class="cdp-name">' + escHtml(head) + '</span>' +
                (s.show_copy ? '<span class="cdp-copy">Copy</span>' : '') + '</div>' +
            '<div class="cdp-body">' +
                (numbers ? '<span class="cdp-gutter">' + shown.map(function (l, i) { return i + 1; }).join('\n') + '</span>' : '') +
                '<pre class="cdp-pre">' + (code === ''
                    ? '<span class="cdp-empty">' + (mini ? 'Code Snippet' : 'Your code will appear here') + '</span>'
                    : escHtml(shown.join('\n'))) + '</pre>' +
            '</div>' +
            (lines.length > shown.length ? '<div class="cdp-more">Show all ' + lines.length + ' lines</div>' : '') +
            (c.caption ? '<div class="cdp-caption">' + escHtml(c.caption) + '</div>' : '') +
        '</div>';
    }

    function codeDialogContent() {
        return {
            code: $('#code-code').val(),
            filename: $('#code-filename').val(),
            caption: $('#code-caption').val()
        };
    }

    function codeDialogSettings() {
        return codeSettings({
            language: $('#code-language').val(),
            theme: $('#code-theme').val(),
            show_copy: $('#code-show-copy').is(':checked'),
            line_numbers: $('#code-line-numbers').is(':checked'),
            wrap: $('#code-wrap').is(':checked'),
            max_height: $('#code-height').val()
        });
    }

    function drawCodePreview() {
        var box = document.getElementById('code-live-preview');
        if (!box) return;
        var c = codeDialogContent();
        var s = codeDialogSettings();
        box.innerHTML = codePreviewHtml(c, s, false);
        // Numbers cannot line up with lines that wrap, so the page drops them;
        // the dialog says so rather than offering a choice that does nothing.
        $('#code-line-numbers').prop('disabled', s.wrap);
        $('#code-numbers-note').prop('hidden', !s.wrap);
        $('#code-example').prop('hidden', $.trim(c.code || '') !== '');
    }

    PageEditor.registerBlockType('code', {
        icon: 'fa-code',
        label: 'Code Snippet',
        defaults: {
            content: { code: '', filename: '', caption: '' },
            settings: { language: 'bash', theme: 'dark', show_copy: true, line_numbers: false, wrap: false, max_height: 'full' }
        },
        renderPreview: function(block) {
            return codePreviewHtml(block.content || {}, codeSettings(block.settings || {}), true);
        },
        renderEditor: function(block) {
            var c = block.content || {};
            var s = codeSettings(block.settings || {});
            var check = function (id, label, on, help) {
                return '<div class="custom-control custom-checkbox mb-2">' +
                    '<input type="checkbox" class="custom-control-input" id="' + id + '"' + (on ? ' checked' : '') + '>' +
                    '<label class="custom-control-label" for="' + id + '">' + label + '</label>' +
                    (help || '') + '</div>';
            };
            return '<div class="vc-section-title">How it will look</div>' +
                '<div id="code-live-preview" class="vc-preview code-live-preview"></div>' +

                '<div class="vc-section-title">Language <small>— it decides the colours on the page; typing usually picks it for you</small></div>' +
                '<select class="form-control form-control-sm mb-2" id="code-language">' +
                    CODE_LANGUAGES.map(function (l) {
                        return '<option value="' + l[0] + '"' + (l[0] === s.language ? ' selected' : '') + '>' + escHtml(l[1]) + '</option>';
                    }).join('') +
                '</select>' +

                '<div class="vc-section-title">Code</div>' +
                '<textarea class="form-control vela-code-input" id="code-code" rows="12" spellcheck="false" ' +
                    'data-code-mode="' + escHtml(s.language) + '" data-code-mode-from="#code-language">' + escHtml(c.code || '') + '</textarea>' +
                '<button type="button" class="btn btn-sm btn-outline-info mt-2 mb-3" id="code-example" hidden><i class="fas fa-magic mr-1"></i> Start from an example</button>' +

                '<div class="pt-grid mb-2">' +
                    '<div class="pt-field"><label for="code-filename">Filename <small>— optional; the language is shown when empty</small></label>' +
                        '<input type="text" class="form-control form-control-sm" id="code-filename" value="' + escHtml(c.filename || '') + '" placeholder="e.g. routes/web.php"></div>' +
                    '<div class="pt-field"><label for="code-caption">Caption <small>— optional, under the code</small></label>' +
                        '<input type="text" class="form-control form-control-sm" id="code-caption" value="' + escHtml(c.caption || '') + '"></div>' +
                '</div>' +

                '<div class="vc-section-title">Look</div>' +
                '<input type="hidden" id="code-theme" value="' + s.theme + '">' +
                carouselTiles('code-theme', s.theme, [
                    { value: 'dark', label: 'Dark', art: '<span class="vc-shape cdt cdt--dark"><b></b><b></b><b></b></span>' },
                    { value: 'light', label: 'Light', art: '<span class="vc-shape cdt cdt--light"><b></b><b></b><b></b></span>' }
                ], 'vela-tiles--2', 'code-tile') +

                '<div class="vc-section-title">How much to show <small>— a longer snippet is folded, with a button for the rest</small></div>' +
                '<input type="hidden" id="code-height" value="' + s.max_height + '">' +
                carouselTiles('code-height', s.max_height, [
                    { value: 'full', label: 'All of it', art: '<span class="vc-shape cdh"><b style="height:34px"></b></span>' },
                    { value: 'medium', label: 'About 16 lines', art: '<span class="vc-shape cdh"><b style="height:22px"></b></span>' },
                    { value: 'short', label: 'About 8 lines', art: '<span class="vc-shape cdh"><b style="height:12px"></b></span>' }
                ], 'vela-tiles--3', 'code-tile') +

                check('code-show-copy', 'A copy button', s.show_copy) +
                check('code-wrap', 'Break long lines <small class="text-muted">— instead of scrolling sideways</small>', s.wrap) +
                check('code-line-numbers', 'Line numbers', s.line_numbers,
                    '<small class="form-text text-muted" id="code-numbers-note" hidden>Numbers cannot line up with broken lines, so they are left off while lines break.</small>');
        },
        initEditor: function() {
            var changed = function () { _blockEditTouched = true; drawCodePreview(); };
            $(document).off('click.code').on('click.code', '.code-tile', function () {
                var $tile = $(this);
                $tile.closest('.vela-tiles').find('.code-tile').removeClass('active').attr('aria-pressed', 'false');
                $tile.addClass('active').attr('aria-pressed', 'true');
                $('#' + $tile.data('input')).val($tile.data('value'));
                changed();
            }).on('click.code', '#code-example', function () {
                // Through jQuery: the code editor's valHooks entry is what
                // carries a value into CodeMirror.
                $('#code-code').val(CODE_EXAMPLE);
                changed();
            });
            $(document).off('input.code change.code')
                .on('input.code change.code', '#code-code, #code-filename, #code-caption, #code-language, #code-show-copy, #code-wrap, #code-line-numbers', changed);
            drawCodePreview();
        },
        collectData: function(block) {
            // Kept, not rebuilt: a key this dialog does not show survives a save.
            return {
                content: $.extend({}, block.content, codeDialogContent()),
                settings: $.extend({}, block.settings, codeDialogSettings())
            };
        }
    });

    // --- Reviews: summary, carousel and grid -------------------------------
    //
    // The three of them show what the Reviews section holds, so their dialogs
    // are built from one place and drawn with real reviews. Their stars were
    // an icon font no public layout loads; here and on the page they are SVG.
    // Services\Blocks\Reviews is the page's side.

    function reviewData() {
        var cfg = (window.PageEditorConfig && window.PageEditorConfig.reviews) || {};
        return { byMin: cfg.byMin || {}, samples: cfg.samples || [] };
    }

    function reviewTotals(minRating) {
        return reviewData().byMin[minRating] || { count: 0, average: 0 };
    }

    // The same five stars as the page, half ones and all.
    function reviewStarsHtml(rating) {
        var path = 'M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.11-6.46-4.7-4.58 6.49-.94z';
        var out = '<span class="review-stars">';
        for (var i = 1; i <= 5; i++) {
            var fill = Math.max(0, Math.min(1, rating - (i - 1)));
            var state = fill >= 0.75 ? 'full' : (fill >= 0.25 ? 'half' : 'empty');
            var id = 'rp-half-' + (reviewStarsHtml.n = (reviewStarsHtml.n || 0) + 1);
            out += '<svg class="review-star review-star--' + state + '" viewBox="0 0 24 24">';
            out += state === 'half'
                ? '<defs><linearGradient id="' + id + '"><stop offset="50%" stop-color="currentColor"></stop>' +
                  '<stop offset="50%" stop-color="currentColor" stop-opacity="0"></stop></linearGradient></defs>' +
                  '<path d="' + path + '" fill="url(#' + id + ')" stroke="currentColor" stroke-width="1.2"></path>'
                : '<path d="' + path + '" fill="' + (state === 'full' ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="1.2"></path>';
            out += '</svg>';
        }
        return out + '</span>';
    }

    function reviewStatus(minRating) {
        var cfg = window.PageEditorConfig || {};
        var totals = reviewTotals(minRating);
        var link = cfg.reviewsUrl ? '<a href="' + escHtml(cfg.reviewsUrl) + '" target="_blank">Tools → Reviews</a>' : 'Tools → Reviews';
        // "1 stars or more" is every review there is; say that instead.
        if (!totals.count) {
            return {
                level: 'warn',
                short: '<i class="fas fa-exclamation-triangle"></i> Nothing to show yet',
                long: '<strong>Visitors see nothing here yet.</strong> ' + (minRating > 1
                    ? 'No published review is ' + minRating + ' stars or more.'
                    : 'There is no published review.') + ' Reviews live in ' + link + '.'
            };
        }
        var reviews = totals.count + ' review' + (totals.count === 1 ? '' : 's');
        var many = minRating > 1 ? reviews + ' of ' + minRating + ' stars or more' : 'all ' + reviews;
        return {
            level: 'ok',
            short: '<i class="fas fa-check"></i> ' + many + ', ' + totals.average.toFixed(1) + ' average',
            long: 'Shows ' + many + ', averaging ' + totals.average.toFixed(1) + '. They are kept in ' + link + '.'
        };
    }

    function reviewBackground(background) {
        var bg = background ? swatchValue(background, '') : '';
        var pairs = { 'token:accent': 'token:accent-ink', 'token:band': 'token:band-ink' };
        var ink = bg ? (pairs[background] ? swatchValue(pairs[background], '#ffffff') : (background.indexOf('token:') === 0 ? swatchValue('token:ink', '#1f2937') : (pricingInk(bg) || '#1f2937'))) : '';
        return { bg: bg, vars: bg ? '--rp-bg:' + bg + ';--rp-ink:' + ink + ';' : '' };
    }

    function reviewSummarySettings(s) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        var n = parseInt(s.min_rating, 10);
        return {
            min_rating: isNaN(n) ? 1 : Math.max(1, Math.min(5, n)),
            layout: one(s.layout, ['row', 'card', 'large']),
            text_alignment: one(s.text_alignment, ['center', 'left', 'right']),
            background: s.background || '',
            show_count: s.show_count === undefined ? true : !!s.show_count,
            button_style: one(s.button_style, ['solid', 'pill', 'outline'])
        };
    }

    function reviewListSettings(s, defaultCount, withColumns) {
        var one = function (value, allowed) { return allowed.indexOf(value) > -1 ? value : allowed[0]; };
        var num = function (value, fallback, min, max) {
            var n = parseInt(value, 10);
            return isNaN(n) ? fallback : Math.max(min, Math.min(max, n));
        };
        var out = {
            min_rating: num(s.min_rating, 1, 1, 5),
            max_count: num(s.max_count, defaultCount, 1, 50),
            card_style: one(s.card_style, ['bordered', 'soft', 'plain']),
            text_alignment: one(s.text_alignment, ['left', 'center', 'right']),
            background: s.background || '',
            show_date: s.show_date === undefined ? true : !!s.show_date,
            show_source: s.show_source === undefined ? false : !!s.show_source
        };
        if (withColumns) out.columns = num(s.columns, 3, 1, 4);
        return out;
    }

    function reviewSummaryPreviewHtml(c, s, mini) {
        var totals = reviewTotals(s.min_rating);
        var paint = reviewBackground(s.background);
        var average = totals.count ? totals.average : 4.5;
        return '<div class="rp rp--summary rp--' + s.layout + ' rp--align-' + s.text_alignment + (paint.bg ? ' has-bg' : '') + (mini ? ' rp--mini' : '') + '" style="' + paint.vars + '">' +
            (c.heading ? '<span class="rp-heading">' + escHtml(c.heading) + '</span>' : '') +
            '<span class="rp-rating">' + reviewStarsHtml(average) +
                '<span class="rp-text"><b>' + average.toFixed(1) + '</b> out of 5' +
                (s.show_count ? '<span class="rp-count"> based on ' + (totals.count || 0) + ' review' + (totals.count === 1 ? '' : 's') + '</span>' : '') +
                '</span>' +
            '</span>' +
            (c.note ? '<span class="rp-note">' + escHtml(c.note) + '</span>' : '') +
            (c.button_text ? '<span class="rp-btn rp-btn--' + s.button_style + '">' + escHtml(c.button_text) + '</span>' : '') +
        '</div>' + (mini ? reviewMiniStatus(s.min_rating) : '');
    }

    function reviewMiniStatus(minRating) {
        var status = reviewStatus(minRating);
        return '<div class="vela-field-status vela-field-status--' + status.level + '">' + status.short + '</div>';
    }

    function reviewCardsPreviewHtml(kind, c, s, mini) {
        var data = reviewData();
        var paint = reviewBackground(s.background);
        var samples = data.samples.filter(function (r) { return r.rating >= s.min_rating; }).slice(0, Math.min(s.max_count, mini ? 2 : (s.columns || 3)));
        if (!samples.length) {
            samples = [{ author: 'A visitor', rating: 5, text: 'Their words appear here.', date: '' }];
        }
        var cards = samples.map(function (r) {
            return '<span class="rp-card">' +
                '<span class="rp-card-head"><b>' + escHtml(r.author) + '</b>' + reviewStarsHtml(r.rating) + '</span>' +
                (r.text ? '<span class="rp-card-text">' + escHtml(r.text) + '</span>' : '') +
                ((s.show_date && r.date) || (s.show_source && r.source)
                    ? '<span class="rp-card-meta">' + (s.show_date && r.date ? escHtml(r.date) : '') +
                      (s.show_source && r.source ? ' · ' + escHtml(r.source.charAt(0).toUpperCase() + r.source.slice(1)) : '') + '</span>'
                    : '') +
            '</span>';
        }).join('');
        return '<div class="rp rp--' + kind + ' rp--' + s.card_style + ' rp--align-' + s.text_alignment + (paint.bg ? ' has-bg' : '') + (mini ? ' rp--mini' : '') + '" style="' + paint.vars + (s.columns ? '--rp-columns:' + s.columns + ';' : '') + '">' +
            (c.heading ? '<span class="rp-heading">' + escHtml(c.heading) + '</span>' : '') +
            '<span class="rp-items">' + cards + '</span>' +
        '</div>' + (mini ? reviewMiniStatus(s.min_rating) : '');
    }

    function reviewStarTiles(id, value) {
        return carouselTiles(id, String(value), [1, 2, 3, 4, 5].map(function (n) {
            return { value: String(n), label: n === 1 ? 'All reviews' : n + ' stars and up', art: '<span class="vc-shape rst">' + reviewStarsHtml(n) + '</span>' };
        }), 'vela-tiles--5', 'review-tile');
    }

    function reviewBackgroundPicker(prefix, background) {
        var bgTile = function (value, label, swatch) {
            var on = value === background;
            return '<button type="button" class="vela-tile review-bg-tile' + (on ? ' active' : '') + '" aria-pressed="' + on + '" data-value="' + escHtml(value) + '">' +
                '<span class="vc-shape cb" style="' + swatch + '"><b></b></span><span class="vela-tile-label">' + label + '</span></button>';
        };
        var token = function (name, fallback) { return 'background:' + escHtml(swatchValue(name, fallback)) + ';'; };
        return '<div class="vc-section-title">Background <small>— the text colour is chosen to stay readable</small></div>' +
            '<div class="vela-tiles vela-tiles--4 mb-2">' +
                bgTile('', 'Theme\'s own', 'background:repeating-linear-gradient(45deg,#f3f4f6 0 6px,#fff 6px 12px);') +
                bgTile('token:band', 'Band', token('token:band', '#1a1a1a')) +
                bgTile('token:accent', 'Accent', token('token:accent', '#2563eb')) +
                bgTile('token:surface', 'Soft', token('token:surface', '#f9fafb')) +
            '</div>' +
            '<details class="pricing-colours mb-3" id="review-bg-custom"' + (background && ['token:band', 'token:accent', 'token:surface'].indexOf(background) === -1 ? ' open' : '') + '>' +
                '<summary class="vc-section-title" style="cursor:pointer;display:list-item;">Another colour</summary>' +
                colourField(prefix + '-background', 'Background', background, 'review') +
            '</details>';
    }

    function reviewAlignTiles(id, value) {
        return carouselTiles(id, value, [
            { value: 'left', label: 'Left', art: '<span class="vc-shape cal cal--left"><b></b><b></b></span>' },
            { value: 'center', label: 'Centre', art: '<span class="vc-shape cal cal--center"><b></b><b></b></span>' },
            { value: 'right', label: 'Right', art: '<span class="vc-shape cal cal--right"><b></b><b></b></span>' }
        ], 'vela-tiles--3', 'review-tile');
    }

    function reviewCheck(id, label, on, help) {
        return '<div class="custom-control custom-checkbox mb-2">' +
            '<input type="checkbox" class="custom-control-input" id="' + id + '"' + (on ? ' checked' : '') + '>' +
            '<label class="custom-control-label" for="' + id + '">' + label + '</label>' + (help || '') + '</div>';
    }

    function drawReviewPreview() {
        var box = document.getElementById('review-live-preview');
        if (!box || !box.dataset.kind) return;
        var kind = box.dataset.kind;
        var c = reviewDialogContent(kind);
        var s = reviewDialogSettings(kind);
        box.innerHTML = kind === 'summary' ? reviewSummaryPreviewHtml(c, s, false) : reviewCardsPreviewHtml(kind, c, s, false);
        var status = reviewStatus(s.min_rating);
        $('#review-status').attr('class', 'alert alert-' + (status.level === 'ok' ? 'success' : 'warning') + ' py-2 px-3 mb-2')
            .html('<span>' + status.long + '</span>');
        $('.review-bg-tile').each(function () {
            var on = String($(this).data('value')) === s.background;
            $(this).toggleClass('active', on).attr('aria-pressed', on ? 'true' : 'false');
        });
    }

    function reviewDialogContent(kind) {
        var c = { heading: $('#review-heading').val() };
        if (kind === 'summary') {
            c.note = $('#review-note').val();
            c.button_text = $('#review-btn-text').val();
            c.button_url = $('#review-btn-url').val();
        }
        return c;
    }

    function reviewDialogSettings(kind) {
        var common = {
            min_rating: $('#review-min-rating').val(),
            text_alignment: $('#review-align').val(),
            background: $('#review-background-text').val() || ''
        };
        if (kind === 'summary') {
            return reviewSummarySettings($.extend(common, {
                layout: $('#review-layout').val(),
                show_count: $('#review-show-count').is(':checked'),
                button_style: $('#review-btn-style').val()
            }));
        }
        return reviewListSettings($.extend(common, {
            max_count: $('#review-max-count').val(),
            columns: $('#review-columns').val(),
            card_style: $('#review-card-style').val(),
            show_date: $('#review-show-date').is(':checked'),
            show_source: $('#review-show-source').is(':checked')
        }), kind === 'grid' ? 12 : 10, kind === 'grid');
    }

    function reviewEditorHtml(kind, block) {
        var c = block.content || {};
        var s = kind === 'summary'
            ? reviewSummarySettings(block.settings || {})
            : reviewListSettings(block.settings || {}, kind === 'grid' ? 12 : 10, kind === 'grid');
        var head = '<div class="vc-section-title">How it will look</div>' +
            '<div id="review-live-preview" class="vc-preview review-live-preview" data-kind="' + kind + '"></div>' +
            '<div id="review-status" class="alert py-2 px-3 mb-2" style="font-size:.85rem;"></div>' +
            '<div class="pt-grid mb-2"><div class="pt-field pt-field--wide"><label for="review-heading">Heading <small>— optional, e.g. What our guests say</small></label>' +
                '<input type="text" class="form-control form-control-sm" id="review-heading" value="' + escHtml(c.heading || '') + '"></div></div>' +
            '<div class="vc-section-title">Which reviews <small>— they are kept in Tools → Reviews</small></div>' +
            '<input type="hidden" id="review-min-rating" value="' + s.min_rating + '">' +
            reviewStarTiles('review-min-rating', s.min_rating);

        if (kind === 'summary') {
            return head +
                '<div class="pt-grid mb-2">' +
                    '<div class="pt-field pt-field--wide"><label for="review-note">Line under the stars <small>— optional</small></label>' +
                        '<input type="text" class="form-control form-control-sm" id="review-note" value="' + escHtml(c.note || '') + '"></div>' +
                    '<div class="pt-field"><label for="review-btn-text">Button <small>— optional</small></label>' +
                        '<input type="text" class="form-control form-control-sm" id="review-btn-text" value="' + escHtml(c.button_text || '') + '" placeholder="e.g. Read all reviews"></div>' +
                    '<div class="pt-field"><label for="review-btn-url">Button link</label>' +
                        '<input type="text" class="form-control form-control-sm vela-link-input" id="review-btn-url" value="' + escHtml(c.button_url || '') + '" placeholder="/reviews"></div>' +
                '</div>' +
                '<div class="vc-section-title">Layout</div>' +
                '<input type="hidden" id="review-layout" value="' + s.layout + '">' +
                carouselTiles('review-layout', s.layout, [
                    { value: 'row', label: 'One line', art: '<span class="vc-shape rl rl--row"><b></b><b></b></span>' },
                    { value: 'card', label: 'Raised card', art: '<span class="vc-shape rl rl--card"><span><b></b><b></b></span></span>' },
                    { value: 'large', label: 'Large', art: '<span class="vc-shape rl rl--large"><b></b><b></b></span>' }
                ], 'vela-tiles--3', 'review-tile') +
                reviewBackgroundPicker('review', s.background) +
                '<div class="hero-two">' +
                    '<div><div class="vc-section-title">Alignment</div>' +
                        '<input type="hidden" id="review-align" value="' + s.text_alignment + '">' + reviewAlignTiles('review-align', s.text_alignment) + '</div>' +
                    '<div><div class="vc-section-title">Button</div>' +
                        '<input type="hidden" id="review-btn-style" value="' + s.button_style + '">' +
                        carouselTiles('review-btn-style', s.button_style, [
                            { value: 'solid', label: 'Solid', art: '<span class="vc-shape hb hb--solid"><b></b><b></b></span>' },
                            { value: 'pill', label: 'Rounded', art: '<span class="vc-shape hb hb--pill"><b></b><b></b></span>' },
                            { value: 'outline', label: 'Outline', art: '<span class="vc-shape hb hb--outline"><b></b><b></b></span>' }
                        ], 'vela-tiles--3', 'review-tile') + '</div>' +
                '</div>' +
                reviewCheck('review-show-count', 'Say how many reviews it is based on', s.show_count);
        }

        return head +
            '<div class="pt-grid mb-2">' +
                '<div class="pt-field"><label for="review-max-count">How many to show <small>— newest first</small></label>' +
                    '<input type="number" class="form-control form-control-sm" id="review-max-count" min="1" max="50" value="' + s.max_count + '"></div>' +
            '</div>' +
            (kind === 'grid'
                ? '<div class="vc-section-title">Columns <small>— fewer as the screen narrows</small></div>' +
                  '<input type="hidden" id="review-columns" value="' + s.columns + '">' +
                  carouselTiles('review-columns', String(s.columns), [1, 2, 3, 4].map(function (n) {
                      return { value: String(n), label: n + (n === 1 ? ' column' : ' columns'), art: '<span class="vc-shape rc rc--' + n + '"><b></b><b></b><b></b><b></b></span>' };
                  }), 'vela-tiles--4', 'review-tile')
                : '') +
            '<div class="vc-section-title">Cards</div>' +
            '<input type="hidden" id="review-card-style" value="' + s.card_style + '">' +
            carouselTiles('review-card-style', s.card_style, [
                { value: 'bordered', label: 'Bordered', art: '<span class="vc-shape rk rk--bordered"><b></b></span>' },
                { value: 'soft', label: 'Soft', art: '<span class="vc-shape rk rk--soft"><b></b></span>' },
                { value: 'plain', label: 'Plain', art: '<span class="vc-shape rk rk--plain"><b></b></span>' }
            ], 'vela-tiles--3', 'review-tile') +
            reviewBackgroundPicker('review', s.background) +
            '<div class="vc-section-title">Alignment</div>' +
            '<input type="hidden" id="review-align" value="' + s.text_alignment + '">' + reviewAlignTiles('review-align', s.text_alignment) +
            reviewCheck('review-show-date', 'The date of each review', s.show_date) +
            reviewCheck('review-show-source', 'Where each review came from <small class="text-muted">— e.g. Google</small>', s.show_source);
    }

    function reviewBlockConfig(kind, icon, label) {
        var defaults = kind === 'summary'
            ? {
                content: { heading: '', note: '', button_text: '', button_url: '' },
                settings: { min_rating: 1, layout: 'row', text_alignment: 'center', background: '', show_count: true, button_style: 'solid' }
            }
            : {
                content: { heading: '' },
                settings: $.extend({
                    min_rating: 1, max_count: kind === 'grid' ? 12 : 10, card_style: 'bordered',
                    text_alignment: 'left', background: '', show_date: true, show_source: false
                }, kind === 'grid' ? { columns: 3 } : {})
            };

        return {
            icon: icon,
            label: label,
            defaults: defaults,
            renderPreview: function (block) {
                var c = block.content || {};
                return kind === 'summary'
                    ? reviewSummaryPreviewHtml(c, reviewSummarySettings(block.settings || {}), true)
                    : reviewCardsPreviewHtml(kind, c, reviewListSettings(block.settings || {}, kind === 'grid' ? 12 : 10, kind === 'grid'), true);
            },
            renderEditor: function (block) { return reviewEditorHtml(kind, block); },
            initEditor: function () {
                var changed = function () { _blockEditTouched = true; drawReviewPreview(); };
                $(document).off('click.review').on('click.review', '.review-tile', function () {
                    var $tile = $(this);
                    $tile.closest('.vela-tiles').find('.review-tile').removeClass('active').attr('aria-pressed', 'false');
                    $tile.addClass('active').attr('aria-pressed', 'true');
                    $('#' + $tile.data('input')).val($tile.data('value'));
                    changed();
                }).on('click.review', '.review-bg-tile', function () {
                    var v = String($(this).data('value'));
                    $('#review-background-text').val(v);
                    $('#review-background').val(swatchValue(v, '#ffffff'));
                    $('#review-bg-custom .vela-token-chip').removeClass('is-on');
                    changed();
                });
                $(document).off('input.review change.review')
                    .on('input.review change.review', '#review-heading, #review-note, #review-btn-text, #review-max-count, #review-show-count, #review-show-date, #review-show-source', changed);
                bindColourFields('review', changed);
                drawReviewPreview();
            },
            collectData: function (block) {
                // Kept, not rebuilt: a key this dialog does not show survives a save.
                return {
                    content: $.extend({}, block.content, reviewDialogContent(kind)),
                    settings: $.extend({}, block.settings, reviewDialogSettings(kind))
                };
            }
        };
    }

    // Spelled out one by one: the three of them share a dialog, but each still
    // registers under its own name, which is what BlockManifestTest looks for.
    PageEditor.registerBlockType('review-summary', reviewBlockConfig('summary', 'fa-star-half-alt', 'Review Summary'));
    PageEditor.registerBlockType('review-carousel', reviewBlockConfig('carousel', 'fa-star', 'Review Carousel'));
    PageEditor.registerBlockType('review-grid', reviewBlockConfig('grid', 'fa-th', 'Review Grid'));

    // =========================================================================
    // Core editor functions (use registry)
    // =========================================================================

    // --- Init ---
    function init(existingRows) {
        registerFieldBlocks();
        if (existingRows && existingRows.length) {
            rows = parseExistingRows(existingRows);
        }
        renderRows();
        initRowSortable();
        bindFormEvents();
        bindLinkSuggest();
        // The canvas previews are drawn from the swatches; a dialog opened
        // afterwards picks them up as it is drawn.
        loadThemeColours(renderRows);
    }

    // --- Blocks whose editing is a plain form -------------------------------
    //
    // Most blocks here are hand-written because their editing genuinely is:
    // a rich-text canvas, a media browser, a repeater of pricing tiers. Five
    // were not hand-written for any such reason — they were simply never got
    // to, and a page carrying one showed "Unknown block type" with no way for
    // its owner to change a word.
    //
    // Their shape is declared in PHP, beside the block's registration, and the
    // form is built from it here. Adding a block of that kind no longer means
    // finding a place for it in six thousand lines of this file.

    function fieldId(type, key) {
        return 'vela-field-' + type.replace(/[^a-z0-9]+/gi, '-') + '-' + key;
    }

    function fieldValue(block, field) {
        var bag = (field.in === 'settings' ? block.settings : block.content) || {};
        return bag[field.key];
    }

    function renderField(type, block, field) {
        var id = fieldId(type, field.key);
        var value = fieldValue(block, field);
        var label = '<label for="' + id + '">' + escHtml(field.label || field.key) + '</label>';
        var help = field.help ? '<small class="form-text text-muted">' + escHtml(field.help) + '</small>' : '';
        var input;

        if (field.type === 'textarea' || field.type === 'code') {
            // A code field follows the block's Language select when it has one.
            var mono = field.type === 'code'
                ? ' spellcheck="false" data-code-mode="' + escHtml(field.mode || 'text') + '"' +
                  ' data-code-mode-from="#' + fieldId(type, 'language') + '"'
                : '';
            input = '<textarea class="form-control' + (field.type === 'code' ? ' vela-code-input' : '') + '" id="' + id + '" rows="' + (field.type === 'code' ? 10 : 3) + '"' +
                mono + '>' + escHtml(value == null ? '' : String(value)) + '</textarea>';
        } else if (field.type === 'select') {
            var opts = Object.keys(field.options || {}).map(function (k) {
                return '<option value="' + escHtml(k) + '"' + (String(value) === k ? ' selected' : '') + '>' +
                    escHtml(field.options[k]) + '</option>';
            }).join('');
            input = '<select class="form-control" id="' + id + '">' + opts + '</select>';
        } else if (field.type === 'toggle') {
            // Rendered as its own group so the label sits beside the box, and
            // returned early: the shared label above would repeat it.
            return '<div class="form-group form-check">' +
                '<input type="checkbox" class="form-check-input" id="' + id + '"' + (value ? ' checked' : '') + '>' +
                '<label class="form-check-label" for="' + id + '">' + escHtml(field.label || field.key) + '</label>' +
                help + '</div>';
        } else if (field.type === 'number') {
            input = '<input type="number" class="form-control" id="' + id + '" value="' +
                escHtml(value == null ? '' : String(value)) + '"' +
                (field.min != null ? ' min="' + escHtml(String(field.min)) + '"' : '') +
                (field.max != null ? ' max="' + escHtml(String(field.max)) + '"' : '') + '>';
        } else {
            input = '<input type="text" class="form-control" id="' + id + '" value="' +
                escHtml(value == null ? '' : String(value)) + '">';
        }

        return '<div class="form-group">' + label + input + help + '</div>';
    }

    function readField(type, field) {
        var $el = $('#' + fieldId(type, field.key));
        if (!$el.length) return undefined;
        if (field.type === 'toggle') return $el.is(':checked');
        if (field.type === 'number') {
            var n = parseInt($el.val(), 10);
            return isNaN(n) ? undefined : n;
        }
        return $el.val();
    }

    function registerFieldBlocks() {
        var schemas = window.VelaBlockFields || {};

        Object.keys(schemas).forEach(function (type) {
            // A hand-written editor always wins: a plugin may replace one of
            // these with something better, and it registers before init runs.
            if (PageEditor.blockTypes[type]) return;

            var schema = schemas[type];
            var fields = schema.fields || [];

            PageEditor.registerBlockType(type, {
                icon: schema.icon,
                label: schema.label,
                defaults: schema.defaults,
                renderPreview: function (block) {
                    // The first text field is the closest thing these blocks
                    // have to a headline; failing that, say what it is rather
                    // than drawing an empty box.
                    var first = fields.filter(function (f) {
                        return f.type === 'text' || f.type === 'textarea' || f.type === 'code';
                    })[0];
                    var text = first ? fieldValue(block, first) : '';
                    return text
                        ? escHtml(String(text).slice(0, 120))
                        : '<em>' + escHtml(schema.label) + '</em>';
                },
                renderEditor: function (block) {
                    var note = schema.note
                        ? '<div class="alert alert-info py-2 px-3" style="font-size:.85rem;">' +
                          escHtml(schema.note) + '</div>'
                        : '';
                    return note + fields.map(function (f) {
                        return renderField(type, block, f);
                    }).join('');
                },
                initEditor: function () {},
                collectData: function (block) {
                    var out = {
                        content: $.extend({}, block.content),
                        settings: $.extend({}, block.settings),
                    };
                    fields.forEach(function (f) {
                        var v = readField(type, f);
                        if (v === undefined) return;
                        out[f.in === 'settings' ? 'settings' : 'content'][f.key] = v;
                    });
                    return out;
                },
            });
        });
    }

    function parseExistingRows(data) {
        return data.map(function(row) {
            var colMap = {};
            (row.blocks || []).forEach(function(b) {
                var ci = b.column_index || 0;
                if (!colMap[ci]) colMap[ci] = { width: b.column_width || 12, blocks: [] };
                colMap[ci].blocks.push({
                    id: b.id,
                    type: b.type,
                    content: b.content || {},
                    settings: b.settings || {},
                    background_color: b.background_color || '',
                    background_image: b.background_image || '',
                    text_color: b.text_color || '',
                    text_alignment: b.text_alignment || '',
                    padding: b.padding || '',
                    order: b.order_column || 0
                });
            });
            var columns = [];
            var indices = Object.keys(colMap).map(Number).sort(function(a, b) { return a - b; });
            indices.forEach(function(ci) {
                var col = colMap[ci];
                col.blocks.sort(function(a, b) { return a.order - b.order; });
                columns.push({ width: col.width, blocks: col.blocks });
            });
            if (!columns.length) columns = [{ width: 12, blocks: [] }];
            return {
                id: row.id,
                name: row.name || '',
                css_class: row.css_class || '',
                background_color: row.background_color || '',
                background_image: row.background_image || '',
                text_color: row.text_color || '',
                text_alignment: row.text_alignment || '',
                padding: row.padding || '',
                width: row.width || 'contained',
                order: row.order_column || 0,
                columns: columns
            };
        });
    }

    // --- Row Management ---
    function addRow() {
        var newRow = { id: uid(), name: '', css_class: '', background_color: '', background_image: '', text_color: '', text_alignment: '', padding: '', width: 'contained', order: rows.length, columns: [{ width: 12, blocks: [] }] };
        rows.push(newRow);
        renderRows();
        initRowSortable();
        openColumnLayoutModal(newRow.id);
    }

    function removeRow(rowId) {
        if (!confirm('Remove this row and all its blocks?')) return;
        rows = rows.filter(function(r) { return r.id != rowId; });
        renderRows();
        initRowSortable();
    }

    function renderRows() {
        var $container = $('#rows-container');
        $container.empty();
        rows.forEach(function(row, ri) {
            $container.append(buildRowHtml(row, ri));
        });
        rows.forEach(function(row) {
            initBlockSortable(row.id);
        });

        // Nearly every change to the page ends here, so one hook covers adding,
        // removing, duplicating and reordering without each of them having to
        // remember to record itself.
        notePageHistory();
    }

    // --- Undo: the page and its blocks --------------------------------------

    function pageState() {
        return JSON.stringify(rows);
    }

    function notePageHistory() {
        noteHistory(_pageHistory, pageState());
        updateHistoryButtons();
    }

    function applyPageState(json) {
        _restoring = true;
        try {
            rows = JSON.parse(json);
            renderRows();
            initRowSortable();
        } finally {
            _restoring = false;
        }
        updateHistoryButtons();
    }

    // --- Undo: one imported section -----------------------------------------

    function blockState() {
        if (!_htmlDoc) return null;
        return JSON.stringify({ html: serializeBlockHtml(_htmlDoc), hidden: _htmlHidden });
    }

    function noteBlockHistory() {
        noteHistory(_blockHistory, blockState());
        updateHistoryButtons();
    }

    function applyBlockState(json) {
        var state = JSON.parse(json);
        _restoring = true;
        try {
            _htmlDoc = parseBlockHtml(state.html);
            _htmlHidden = (state.hidden || []).slice();
            // Styling given to one part — a colour, a size, a picture behind
            // it — is held in memory as well as written into the markup, and
            // it is the memory that the next redraw writes back from. Left as
            // it was, undo put the old markup in place and the redraw painted
            // the new styling straight back over it: a background picture
            // could not be undone at all. Read again from the markup being
            // restored, the same way it is read when the section is opened.
            var restoredDesign = readDesign(_htmlDoc.querySelector('[data-vela-block]'));
            _htmlPartStyles = JSON.parse(JSON.stringify(restoredDesign.parts || {}));
            // Rebuilt FROM the restored markup. The ordinary redraw folds the
            // form back into the document first, which on the way out of an
            // undo would put the wording that was just undone straight back.
            redrawImportedEditor(true);
        } finally {
            _restoring = false;
        }
        updateHistoryButtons();
    }

    function historyScope() {
        return ($('#block-edit-modal').hasClass('show') && _htmlDoc) ? 'block' : 'page';
    }

    function runUndo() {
        return historyScope() === 'block'
            ? undoHistory(_blockHistory, blockState(), applyBlockState)
            : undoHistory(_pageHistory, pageState(), applyPageState);
    }

    function runRedo() {
        return historyScope() === 'block'
            ? redoHistory(_blockHistory, blockState(), applyBlockState)
            : redoHistory(_pageHistory, pageState(), applyPageState);
    }

    function updateHistoryButtons() {
        var block = historyScope() === 'block';
        var store = block ? _blockHistory : _pageHistory;
        var current = block ? blockState() : pageState();
        // A change still inside the merge window is undoable even though it has
        // not been pushed, or the button would sit greyed out right after an edit.
        var pending = store.last !== null && current !== store.last;

        $('.vela-undo-btn').prop('disabled', !(store.past.length || pending));
        $('.vela-redo-btn').prop('disabled', !store.future.length);
    }

    function buildRowHtml(row, ri) {
        var colsHtml = '';
        row.columns.forEach(function(col, ci) {
            var blocksHtml = '';
            col.blocks.forEach(function(block, bi) {
                blocksHtml += buildBlockHtml(block, ci, bi);
            });
            var mdWidth = Math.round((col.width / 12) * 12);
            var pctWidth = Math.round((col.width / 12) * 100);
            colsHtml += '<div class="col-md-' + mdWidth + ' page-column-editor" data-col-index="' + ci + '">' +
                '<div class="column-header-label">Col ' + (ci + 1) + ' (' + pctWidth + '%)</div>' +
                '<div class="blocks-sortable" data-row-id="' + row.id + '" data-col-index="' + ci + '">' +
                    blocksHtml +
                '</div>' +
                '<button type="button" class="btn btn-sm btn-outline-success btn-block mt-1 add-block-btn" data-row-id="' + row.id + '" data-col-index="' + ci + '">' +
                    '<i class="fas fa-plus"></i> Add Block' +
                '</button>' +
                '</div>';
        });

        var bgIndicator = '';
        if (row.background_color || row.background_image) {
            var bgParts = [];
            if (row.background_color) bgParts.push('<span class="row-bg-swatch" style="display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid #ccc;vertical-align:middle;background:' + escHtml(row.background_color) + ';"></span>');
            if (row.background_image) bgParts.push('<i class="fas fa-image" style="font-size:0.8em;color:#6c757d;vertical-align:middle;"></i>');
            bgIndicator = '<span class="ml-2" title="Background set">' + bgParts.join(' ') + '</span>';
        }

        return '<div class="card mb-3 page-row-editor" data-row-id="' + row.id + '">' +
            '<div class="card-header d-flex justify-content-between align-items-center">' +
                '<div class="d-flex align-items-center">' +
                    '<span class="drag-handle mr-2"><i class="fas fa-grip-vertical"></i></span>' +
                    '<input type="text" class="form-control form-control-sm row-name-input" placeholder="Row name (optional)" value="' + escHtml(row.name) + '" style="width:200px;" data-row-id="' + row.id + '">' +
                    bgIndicator +
                '</div>' +
                '<div>' +
                    '<button type="button" class="btn btn-sm btn-outline-info row-bg-btn mr-1" data-row-id="' + row.id + '" title="Row Style"><i class="fas fa-paint-roller"></i></button>' +
                    '<button type="button" class="btn btn-sm btn-outline-secondary column-layout-btn mr-1" data-row-id="' + row.id + '" title="Column Layout"><i class="fas fa-columns"></i></button>' +
                    '<button type="button" class="btn btn-sm btn-danger remove-row-btn" data-row-id="' + row.id + '" title="Remove Row"><i class="fas fa-trash"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="card-body py-2">' +
                '<div class="row">' + colsHtml + '</div>' +
            '</div>' +
        '</div>';
    }

    function buildBlockHtml(block, ci, bi) {
        var config = PageEditor.blockTypes[block.type];
        var icon = config ? config.icon : 'fa-cube';
        var label = config ? config.label : block.type;
        var preview = getBlockPreview(block);
        return '<div class="page-block-editor-item" data-col-index="' + ci + '" data-block-index="' + bi + '">' +
            '<div class="block-header">' +
                '<small class="drag-handle"><i class="fas fa-grip-vertical mr-1"></i></small>' +
                '<small><i class="fas ' + icon + '"></i> ' + label + '</small>' +
                '<div>' +
                    '<button type="button" class="btn btn-xs btn-info edit-block-btn" title="Edit"><i class="fas fa-edit"></i></button> ' +
                    '<button type="button" class="btn btn-xs btn-warning duplicate-block-btn" title="Duplicate"><i class="fas fa-copy"></i></button> ' +
                    '<button type="button" class="btn btn-xs btn-danger remove-block-btn" title="Remove"><i class="fas fa-trash"></i></button>' +
                '</div>' +
            '</div>' +
            '<div class="block-preview-text">' + preview + '</div>' +
        '</div>';
    }

    function getBlockPreview(block) {
        var config = PageEditor.blockTypes[block.type];
        if (config && config.renderPreview) {
            return config.renderPreview(block);
        }
        return '';
    }

    // --- Sortable ---
    function initRowSortable() {
        var el = document.getElementById('rows-container');
        if (el && el._sortable) el._sortable.destroy();
        if (!el) return;
        var s = Sortable.create(el, {
            handle: '.drag-handle',
            animation: 150,
            onEnd: function(evt) {
                var moved = rows.splice(evt.oldIndex, 1)[0];
                rows.splice(evt.newIndex, 0, moved);
                rows.forEach(function(r, i) { r.order = i; });
                // Sortable has already moved the markup, so nothing re-renders
                // here and this is the only chance to record the move.
                notePageHistory();
            }
        });
        el._sortable = s;
    }

    function initBlockSortable(rowId) {
        var row = getRow(rowId);
        if (!row) return;
        row.columns.forEach(function(col, ci) {
            var el = document.querySelector('[data-row-id="' + rowId + '"][data-col-index="' + ci + '"].blocks-sortable');
            if (!el) return;
            if (el._sortable) el._sortable.destroy();
            var s = Sortable.create(el, {
                handle: '.drag-handle',
                animation: 150,
                group: 'blocks-' + rowId,
                onEnd: function(evt) {
                    var fromCi = parseInt(evt.from.getAttribute('data-col-index'));
                    var toCi = parseInt(evt.to.getAttribute('data-col-index'));
                    var block = row.columns[fromCi].blocks.splice(evt.oldIndex, 1)[0];
                    row.columns[toCi].blocks.splice(evt.newIndex, 0, block);
                    row.columns[toCi].blocks.forEach(function(b, i) { b.order = i; });
                    if (fromCi !== toCi) {
                        row.columns[fromCi].blocks.forEach(function(b, i) { b.order = i; });
                    }
                    renderRows();
                    initRowSortable();
                }
            });
            el._sortable = s;
        });
    }

    // --- Block management ---
    function getRow(rowId) {
        return rows.find(function(r) { return r.id == rowId; });
    }

    function removeBlock(rowId, colIndex, blockIndex) {
        var row = getRow(rowId);
        if (!row || !confirm('Remove this block?')) return;
        row.columns[colIndex].blocks.splice(blockIndex, 1);
        renderRows();
        initRowSortable();
    }

    function duplicateBlock(rowId, colIndex, blockIndex) {
        var row = getRow(rowId);
        if (!row) return;
        var block = row.columns[colIndex].blocks[blockIndex];
        var copy = JSON.parse(JSON.stringify(block));
        copy.id = uid();
        copy.order = row.columns[colIndex].blocks.length;
        row.columns[colIndex].blocks.splice(blockIndex + 1, 0, copy);
        renderRows();
        initRowSortable();
    }

    // --- Column Layout ---
    var _layoutTargetRowId = null;
    function openColumnLayoutModal(rowId) {
        _layoutTargetRowId = rowId;
        $('#column-layout-modal').modal('show');
    }

    function setColumnLayout(rowId, widths) {
        var row = getRow(rowId);
        if (!row) return;
        var allBlocks = [];
        row.columns.forEach(function(c) { allBlocks = allBlocks.concat(c.blocks); });
        row.columns = widths.map(function(w) { return { width: w, blocks: [] }; });
        allBlocks.forEach(function(b, i) { row.columns[i % widths.length].blocks.push(b); });
        renderRows();
        initRowSortable();
    }

    // --- Edit Modal (uses registry) ---
    function openEditModal(rowId, colIndex, blockIndex) {
        var row = getRow(rowId);
        if (!row) return;
        var block = row.columns[colIndex].blocks[blockIndex];
        if (!block) return;
        editingRowId = rowId;
        editingColIndex = colIndex;
        editingBlockIndex = blockIndex;

        var config = PageEditor.blockTypes[block.type];
        var html = config ? config.renderEditor(block) : '<em>Unknown block type: ' + escHtml(block.type) + '</em>';

        // Block style fields
        html += '<hr><details class="mt-2"><summary style="cursor:pointer;font-weight:500;font-size:0.9em;"><i class="fas fa-paint-roller mr-1"></i> Block Style</summary><div class="mt-2">' +
            '<div class="form-group"><label>Background Color</label>' +
            '<div class="input-group"><input type="color" class="form-control form-control-color" id="block-bg-color" data-empty="#ffffff" value="' + escHtml(swatchValue(block.background_color, '#ffffff')) + '" style="width:60px;padding:2px;">' +
            '<input type="text" class="form-control" id="block-bg-color-text" value="' + escHtml(block.background_color || '') + '" placeholder="Pick a theme colour above, or type #hex">' +
            '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary" id="block-bg-color-clear" title="Clear"><i class="fas fa-times"></i></button></div></div>' +
            paletteStrip('block-bg-color-text', 'bg', block.background_color) + '</div>' +
            (html.indexOf('id="block-bg-image"') === -1 ? imageField('block-bg-image', 'Background Image', block.background_image) : '') +
            '<div class="form-group"><label>Text Color</label>' +
            '<div class="input-group"><input type="color" class="form-control form-control-color" id="block-text-color" data-empty="#000000" value="' + escHtml(swatchValue(block.text_color, '#000000')) + '" style="width:60px;padding:2px;">' +
            '<input type="text" class="form-control" id="block-text-color-text" value="' + escHtml(block.text_color || '') + '" placeholder="Pick a theme colour above, or type #hex">' +
            '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary" id="block-text-color-clear" title="Clear"><i class="fas fa-times"></i></button></div></div>' +
            paletteStrip('block-text-color-text', 'text', block.text_color) + '</div>' +
            '<div class="row"><div class="col-6"><div class="form-group"><label>Text Alignment</label>' +
            '<select class="form-control" id="block-text-align">' +
            '<option value=""' + (!block.text_alignment ? ' selected' : '') + '>Default</option>' +
            '<option value="left"' + (block.text_alignment === 'left' ? ' selected' : '') + '>Left</option>' +
            '<option value="center"' + (block.text_alignment === 'center' ? ' selected' : '') + '>Center</option>' +
            '<option value="right"' + (block.text_alignment === 'right' ? ' selected' : '') + '>Right</option>' +
            '</select></div></div>' +
            '<div class="col-6"><div class="form-group"><label>Padding</label>' +
            '<input type="text" class="form-control" id="block-padding" value="' + escHtml(block.padding || '') + '" placeholder="e.g. 20px">' +
            '</div></div></div>' +
            '</div></details>';

        $('.modal-title').text('Edit Block: ' + (config ? config.label : block.type));
        clearEditorPreviewPane();
        $('#block-edit-content').html(html);
        // An edit form owns its own save button. It used to be put back only
        // when the dialog CLOSED, which was fine while every edit began with
        // the dialog shut — and stopped being fine once adding a block swaps
        // straight from the type picker (which hides the button, there being
        // nothing to save yet) to this form without closing in between. A
        // new block's form then had no Save Block at all, and Save Page and
        // Ctrl+S did nothing either: both look for that button, see it
        // hidden, and take it for the picker.
        $('#save-block-btn').show();
        if (config && config.initEditor) { config.initEditor(block); }
        moveEditorPreviewIntoPane();

        // Block style color sync
        $('#block-bg-color').on('input', function() { $('#block-bg-color-text').val($(this).val()); });
        $('#block-bg-color-text').on('input', function() { var v = $(this).val(); if (/^#[0-9a-fA-F]{6}$/.test(v)) $('#block-bg-color').val(v); });
        $('#block-bg-color-clear').on('click', function() { $('#block-bg-color-text').val(''); });
        $('#block-text-color').on('input', function() { $('#block-text-color-text').val($(this).val()); });
        $('#block-text-color-text').on('input', function() { var v = $(this).val(); if (/^#[0-9a-fA-F]{6}$/.test(v)) $('#block-text-color').val(v); });
        $('#block-text-color-clear').on('click', function() { $('#block-text-color-text').val(''); });

        $('#block-edit-modal').modal('show');
    }

    // --- Save Block (uses registry) ---
    function saveBlock() {
        var row = getRow(editingRowId);
        if (!row) return;

        // Row background mode
        if (editingColIndex === null && editingBlockIndex === null) {
            row.background_color = $('#row-bg-color-text').val() || '';
            row.background_image = $('#row-bg-image').val() || '';
            row.text_color = $('#row-text-color-text').val() || '';
            row.text_alignment = $('#row-text-align').val() || '';
            row.padding = $('#row-padding').val() || '';
            row.width = $('#row-width').val() === 'full' ? 'full' : 'contained';
            finalizeSave();
            return;
        }

        var block = row.columns[editingColIndex].blocks[editingBlockIndex];
        if (!block) return;

        // A form may refuse, and it is asked before anything is written onto
        // the block: refused halfway, the block style below would already be
        // applied to a block whose own fields were not.
        var formConfig = PageEditor.blockTypes[block.type];
        if (formConfig && typeof formConfig.validate === 'function' && formConfig.validate(block) === false) {
            return;
        }

        // Collect block style fields
        block.background_color = $('#block-bg-color-text').val() || '';
        block.background_image = $('#block-bg-image').val() || '';
        block.text_color = $('#block-text-color-text').val() || '';
        block.text_alignment = $('#block-text-align').val() || '';
        block.padding = $('#block-padding').val() || '';

        var config = PageEditor.blockTypes[block.type];
        if (!config) { finalizeSave(); return; }

        var result = config.collectData(block);
        if (result && typeof result.then === 'function') {
            result.then(function(data) {
                if (data && data.content !== undefined) block.content = data.content;
                if (data && data.settings !== undefined) block.settings = data.settings;
                finalizeSave();
            });
        } else {
            if (result && result.content !== undefined) block.content = result.content;
            if (result && result.settings !== undefined) block.settings = result.settings;
            finalizeSave();
        }
    }

    function finalizeSave() {
        if (editorJsInstance) { try { editorJsInstance.destroy(); } catch(e) {} editorJsInstance = null; }
        // The work is in the page now, so this close has nothing to warn about.
        _committingBlock = true;
        $('#block-edit-modal').modal('hide');
        renderRows();
        initRowSortable();
    }

    // --- Collect Data ---
    function collectData() {
        var data = rows.map(function(row, ri) {
            var blocks = [];
            row.columns.forEach(function(col, ci) {
                col.blocks.forEach(function(block, bi) {
                    blocks.push({
                        id: block.id,
                        column_index: ci,
                        column_width: col.width,
                        order: bi,
                        type: block.type,
                        content: block.content,
                        settings: block.settings,
                        background_color: block.background_color || '',
                        background_image: block.background_image || '',
                        text_color: block.text_color || '',
                        text_alignment: block.text_alignment || '',
                        padding: block.padding || ''
                    });
                });
            });
            return {
                id: row.id,
                name: row.name,
                css_class: row.css_class,
                background_color: row.background_color || '',
                background_image: row.background_image || '',
                text_color: row.text_color || '',
                text_alignment: row.text_alignment || '',
                padding: row.padding || '',
                width: row.width || 'contained',
                order: ri,
                blocks: blocks
            };
        });
        return JSON.stringify(data);
    }

    // --- Event Handlers ---
    function bindFormEvents() {
        // Row events
        $(document).on('click', '#add-row-btn', function() { addRow(); });

        $(document).on('click', '.remove-row-btn', function() {
            removeRow($(this).data('row-id'));
        });

        $(document).on('click', '.column-layout-btn', function() {
            openColumnLayoutModal($(this).data('row-id'));
        });

        $(document).on('click', '.layout-btn', function() {
            var widths = $(this).data('widths');
            if (typeof widths === 'string') widths = JSON.parse(widths);
            setColumnLayout(_layoutTargetRowId, widths);
            $('#column-layout-modal').modal('hide');
        });

        // Block events — "Add Block" picker built dynamically from registry
        $(document).on('click', '.add-block-btn', function() {
            var rowId = $(this).data('row-id');
            var colIndex = parseInt($(this).data('col-index'));
            var buttonsHtml = '';
            Object.keys(PageEditor.blockTypes).forEach(function(type) {
                var cfg = PageEditor.blockTypes[type];
                buttonsHtml += '<button class="btn btn-outline-secondary block-type-btn" data-type="' + escHtml(type) + '">' +
                    '<i class="fas ' + escHtml(cfg.icon) + ' mr-1"></i>' + escHtml(cfg.label) + '</button>';
            });
            var html = '<div class="block-type-picker">' +
                '<p class="mb-2"><strong>Choose a block type:</strong></p>' +
                '<div class="d-flex flex-wrap" style="gap:8px;">' + buttonsHtml + '</div></div>';
            $('#block-edit-content').html(html);
            $('#block-edit-modal .modal-title').text('Add Block');
            clearEditorPreviewPane();
            $('#save-block-btn').hide();
            $(document).off('click.blocktype').on('click.blocktype', '.block-type-btn', function() {
                var type = $(this).data('type');
                $(document).off('click.blocktype');
                var row = getRow(rowId);
                if (!row) return;
                var cfg = PageEditor.blockTypes[type];
                if (!cfg) return;
                var defaults = cfg.defaults || { content: {}, settings: {} };
                var block = {
                    id: uid(),
                    type: type,
                    content: JSON.parse(JSON.stringify(defaults.content || {})),
                    settings: JSON.parse(JSON.stringify(defaults.settings || {})),
                    background_color: '',
                    background_image: '',
                    text_color: '',
                    text_alignment: '',
                    padding: '',
                    order: row.columns[colIndex].blocks.length
                };
                row.columns[colIndex].blocks.push(block);
                renderRows();
                initRowSortable();
                // Swap modal content to the edit form without closing it —
                // openEditModal's own modal('show') is a no-op on a modal that
                // is already up.
                //
                // This used to render the block's own fields and stop there,
                // so a block added and styled in one sitting had no Block
                // Style section at all: no background, no text colour, no
                // padding. The controls appeared only after closing the dialog
                // and opening the block again, which reads as the block not
                // having them.
                openEditModal(rowId, colIndex, row.columns[colIndex].blocks.length - 1);
            });
            $('#block-edit-modal').modal('show');
        });

        $(document).on('click', '.edit-block-btn', function() {
            var $block = $(this).closest('.page-block-editor-item');
            var $sortable = $block.closest('.blocks-sortable');
            var rowId = $sortable.data('row-id');
            var colIndex = parseInt($sortable.data('col-index'));
            var blockIndex = $block.index();
            openEditModal(rowId, colIndex, blockIndex);
        });

        $(document).on('click', '.duplicate-block-btn', function() {
            var $block = $(this).closest('.page-block-editor-item');
            var $sortable = $block.closest('.blocks-sortable');
            var rowId = $sortable.data('row-id');
            var colIndex = parseInt($sortable.data('col-index'));
            var blockIndex = $block.index();
            duplicateBlock(rowId, colIndex, blockIndex);
        });

        $(document).on('click', '.remove-block-btn', function() {
            var $block = $(this).closest('.page-block-editor-item');
            var $sortable = $block.closest('.blocks-sortable');
            var rowId = $sortable.data('row-id');
            var colIndex = parseInt($sortable.data('col-index'));
            var blockIndex = $block.index();
            removeBlock(rowId, colIndex, blockIndex);
        });

        $(document).on('change', '.row-name-input', function() {
            var rowId = $(this).data('row-id');
            var row = getRow(rowId);
            if (row) row.name = $(this).val();
            notePageHistory();
        });

        // Row background settings
    // Presets rather than a box expecting CSS. The field held the whole padding
    // shorthand and was labelled "e.g. 40px 20px", so the one thing anyone came
    // here for — closing the white seam between two sections — was a guess at a
    // syntax. A single length is space above and below; the sides are the
    // template's business, and a full-width row has none.
    var ROW_SPACING = [
        ['0', 'None'],
        ['20px', 'Small (20px)'],
        ['40px', 'Medium (40px)'],
        ['64px', 'Large (64px)'],
        ['80px', 'Extra large (80px)']
    ];

    function spacingField(id, label, value) {
        value = value || '';
        var known = ROW_SPACING.some(function(p) { return p[0] === value; });
        var custom = value !== '' && !known;

        var options = ['<option value=""' + (value === '' ? ' selected' : '') + '>Template default</option>'];
        ROW_SPACING.forEach(function(p) {
            options.push('<option value="' + p[0] + '"' + (value === p[0] ? ' selected' : '') + '>' + p[1] + '</option>');
        });
        options.push('<option value="__custom"' + (custom ? ' selected' : '') + '>Custom\u2026</option>');

        return '<div class="form-group"><label>' + label + '</label>' +
            '<select class="form-control" id="' + id + '-preset">' + options.join('') + '</select>' +
            '<input type="text" class="form-control mt-1" id="' + id + '" value="' + escHtml(value) + '" ' +
                'placeholder="e.g. 40px, or 40px 20px for the sides too"' + (custom ? '' : ' hidden') + '>' +
            '</div>';
    }

        $(document).on('click', '.row-bg-btn', function() {
            var rowId = $(this).data('row-id');
            var row = getRow(rowId);
            if (!row) return;
            var rowWidth = row.width === 'full' ? 'full' : 'contained';
            var html = '<div class="form-group"><label>Row Width</label>' +
                '<select class="form-control" id="row-width">' +
                '<option value="contained"' + (rowWidth === 'contained' ? ' selected' : '') + '>Contained (template default width)</option>' +
                '<option value="full"' + (rowWidth === 'full' ? ' selected' : '') + '>Full Width (edge to edge)</option>' +
                '</select>' +
                '<small class="form-text text-muted">Templates define their own contained width. Full width spans the viewport.</small>' +
                '</div>' +
                '<div class="form-group"><label>Background Color</label>' +
                '<div class="input-group"><input type="color" class="form-control form-control-color" id="row-bg-color" data-empty="#ffffff" value="' + escHtml(swatchValue(row.background_color, '#ffffff')) + '" style="width:60px;padding:2px;">' +
                '<input type="text" class="form-control" id="row-bg-color-text" value="' + escHtml(row.background_color || '') + '" placeholder="Pick a theme colour above, or type #hex">' +
                '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary" id="row-bg-color-clear" title="Clear"><i class="fas fa-times"></i></button></div></div>' +
                paletteStrip('row-bg-color-text', 'bg', row.background_color) + '</div>' +
                imageField('row-bg-image', 'Background Image', row.background_image) +
                '<hr>' +
                '<div class="form-group"><label>Text Color</label>' +
                '<div class="input-group"><input type="color" class="form-control form-control-color" id="row-text-color" data-empty="#000000" value="' + escHtml(swatchValue(row.text_color, '#000000')) + '" style="width:60px;padding:2px;">' +
                '<input type="text" class="form-control" id="row-text-color-text" value="' + escHtml(row.text_color || '') + '" placeholder="Pick a theme colour above, or type #hex">' +
                '<div class="input-group-append"><button type="button" class="btn btn-outline-secondary" id="row-text-color-clear" title="Clear"><i class="fas fa-times"></i></button></div></div>' +
                paletteStrip('row-text-color-text', 'text', row.text_color) + '</div>' +
                '<div class="row"><div class="col-6"><div class="form-group"><label>Text Alignment</label>' +
                '<select class="form-control" id="row-text-align">' +
                '<option value=""' + (!row.text_alignment ? ' selected' : '') + '>Default</option>' +
                '<option value="left"' + (row.text_alignment === 'left' ? ' selected' : '') + '>Left</option>' +
                '<option value="center"' + (row.text_alignment === 'center' ? ' selected' : '') + '>Center</option>' +
                '<option value="right"' + (row.text_alignment === 'right' ? ' selected' : '') + '>Right</option>' +
                '</select></div></div>' +
                '<div class="col-6">' + spacingField('row-padding', 'Space above &amp; below', row.padding) + '</div></div>';
            $('#block-edit-content').html(html);
            $('#block-edit-modal .modal-title').text('Row Style');
            clearEditorPreviewPane();
            editingRowId = rowId;
            editingColIndex = null;
            editingBlockIndex = null;
            $('#save-block-btn').show();
            $('#row-bg-color').on('input', function() { $('#row-bg-color-text').val($(this).val()); });
            $('#row-bg-color-text').on('input', function() { var v = $(this).val(); if (/^#[0-9a-fA-F]{6}$/.test(v)) $('#row-bg-color').val(v); });
            $('#row-bg-color-clear').on('click', function() { $('#row-bg-color-text').val(''); });
            $('#row-text-color').on('input', function() { $('#row-text-color-text').val($(this).val()); });
            $('#row-text-color-text').on('input', function() { var v = $(this).val(); if (/^#[0-9a-fA-F]{6}$/.test(v)) $('#row-text-color').val(v); });
            $('#row-text-color-clear').on('click', function() { $('#row-text-color-text').val(''); });
            $('#row-padding-preset').on('change', function() {
                var choice = $(this).val();
                if (choice === '__custom') { $('#row-padding').removeAttr('hidden').focus(); return; }
                $('#row-padding').attr('hidden', 'hidden').val(choice);
            });
            $('#block-edit-modal').modal('show');
        });

        $(document).on('click', '#save-block-btn', function() { saveBlock(); });

        $(document).on('click', '.admin-acc-header', function(e) {
            e.stopPropagation();
            var $item = $(this).closest('.admin-acc-item');
            var $body = $item.find('.admin-acc-body');
            var $chevron = $item.find('.admin-acc-chevron');
            var isOpen = $item.hasClass('open');
            if (isOpen) {
                $item.removeClass('open');
                $body.css({'max-height': '0', 'padding': '0 15px'});
                $chevron.css('transform', 'rotate(0deg)');
            } else {
                $item.addClass('open');
                $body.css({'max-height': '2000px', 'padding': '10px 15px'});
                $chevron.css('transform', 'rotate(180deg)');
            }
        });

        // Debounced: every keystroke in a time box would otherwise reload the
        // player, which starts buffering the video all over again each time.
        // Leaving a box writes the time back the way it was read — "1.30"
        // becomes "1:30", "90" becomes "1:30" — so what was understood is
        // what is in front of you.
        $(document).on('blur', '.vela-video-time', function() {
            var seconds = videoSeconds($(this).val());
            if (seconds !== null) $(this).val(videoClock(seconds));
        });
        $(document).on('input change', '.vela-video-opt', function() {
            clearTimeout(_videoFormTimer);
            _videoFormTimer = setTimeout(refreshVideoForm, 400);
        });

        // --- Media Browser event handlers ---
        $(document).on('click', '.media-browser-item', function() {
            var url = $(this).data('url');
            var alt = $(this).data('alt') || '';
            var id = $(this).data('id');

            if (_mediaBrowserMulti) {
                // Multi-select mode: toggle selection
                $(this).toggleClass('selected');
                _mediaBrowserSelected = [];
                $('#media-browser-grid .media-browser-item.selected').each(function() {
                    _mediaBrowserSelected.push({ id: $(this).data('id'), url: $(this).data('url'), alt: $(this).data('alt') || '' });
                });
                var count = _mediaBrowserSelected.length;
                $('#bulk-count').text(count);
                $('#media-browser-add-selected').prop('disabled', count === 0);
                return;
            }

            if (_mediaBrowserCallback) {
                _mediaBrowserCallback({ id: id, url: url, alt: alt });
            }
            $('#media-browser-modal').modal('hide');
        });

        $(document).on('click', '#media-browser-add-selected', function() {
            if (_mediaBrowserMultiCallback && _mediaBrowserSelected.length) {
                _mediaBrowserMultiCallback(_mediaBrowserSelected);
            }
            $('#media-browser-modal').modal('hide');
        });

        $(document).on('click', '.clear-media-field', function() {
            $(this).closest('.input-group').find('input[type="text"]').val('').trigger('change');
        });

        $(document).on('input change', '.media-field-input', function() {
            var val = ($(this).val() || '').trim();
            var $preview = $(this).closest('.form-group').find('.media-field-preview');
            if (val) {
                $preview.find('img').attr('src', val);
                $preview.show();
            } else {
                $preview.hide().find('img').attr('src', '');
            }
        });

        $(document).on('click', '.browse-media-field', function() {
            var $input = $(this).closest('.input-group').find('input[type="text"]');
            var $row = $(this).closest('.gallery-image-row, .carousel-slide-row, .testi-row');
            openMediaBrowser(function(media) {
                $input.val(media.url).trigger('change');
                if (media.alt && $row.length) {
                    var $alt = $row.find('.gal-alt');
                    if ($alt.length && !$alt.val()) $alt.val(media.alt);
                }
            });
        });

        $('#media-browser-modal').on('shown.bs.modal shown.coreui.modal', function() {
            $('.modal-backdrop').last().css('z-index', 1065);
        }).on('hidden.bs.modal hidden.coreui.modal', function() {
            if ($('#block-edit-modal').hasClass('show')) {
                $('body').addClass('modal-open');
            }
        });

        var _browserScrollEl = document.getElementById('media-browser-scroll');
        if (_browserScrollEl) {
            _browserScrollEl.addEventListener('scroll', function() {
                if (this.scrollTop + this.clientHeight >= this.scrollHeight - 200) {
                    loadMediaBrowserPage();
                }
            });
        }

        $('#media-browser-upload-btn').on('click', function() {
            $('#media-browser-file').click();
        });

        // Uploading adds to the library and leaves the browser open. It used to
        // hand the first picture straight back and close: in "Bulk Add" there is
        // no single-picture callback, so the upload closed the window and went
        // nowhere, and in every mode a second picture meant opening it again.
        // The new pictures go to the top of the grid — already selected when
        // several are being chosen — and are picked like any other.
        function mediaUploadStatus(html, kind) {
            var $s = $('#media-browser-upload-status');
            if (!$s.length) {
                $s = $('<span id="media-browser-upload-status" style="font-size:.85em;"></span>').insertAfter('#media-browser-upload-btn');
            }
            $s.attr('class', kind === 'error' ? 'text-danger' : 'text-muted').html(html);
        }

        function uploadOneToLibrary(file, csrf) {
            var formData = new FormData();
            formData.append('file', file);
            formData.append('size', 20);
            formData.append('width', 4096);
            formData.append('height', 4096);
            return fetch(getMediaUploadUrl(), {
                method: 'POST',
                headers: { 'X-CSRF-TOKEN': csrf, 'Accept': 'application/json' },
                body: formData
            }).then(function(r) {
                if (!r.ok) throw new Error('upload');
                return r.json();
            }).then(function(resp) {
                return fetch(getMediaUrl(), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': csrf, 'Accept': 'application/json' },
                    body: JSON.stringify({ media_file: resp.name, title: file.name })
                });
            }).then(function(r) {
                if (!r.ok) throw new Error('store');
                return r.json();
            }).then(function(data) {
                if (!data.success || !data.url) throw new Error('store');
                return data;
            });
        }

        $('#media-browser-file').on('change', function() {
            var files = Array.prototype.slice.call(this.files || []);
            var input = this;
            if (!files.length) return;
            var csrf = document.querySelector('meta[name="csrf-token"]').getAttribute('content');
            var $btn = $('#media-browser-upload-btn');
            var done = 0, failed = [];

            $btn.prop('disabled', true).html('<i class="fas fa-spinner fa-spin"></i>');
            $('#media-browser-empty').hide();

            // One at a time, so the pictures land in the order they were chosen
            // and the count says how far it has got.
            files.reduce(function(chain, file) {
                return chain.then(function() {
                    mediaUploadStatus('Uploading ' + (done + failed.length + 1) + ' of ' + files.length + '…');
                    return uploadOneToLibrary(file, csrf).then(function(data) {
                        done++;
                        // The full picture, not data.thumb: the thumbnail is made after
                        // the upload answers, so its address is a broken image for now.
                        var $el = $('<div class="media-browser-item is-new">')
                            .attr('data-id', data.media_id)
                            .attr('data-url', data.url)
                            .attr('data-alt', '')
                            .append($('<img>').attr('src', data.url).attr('alt', file.name))
                            .append($('<div class="media-browser-name">').text(file.name));
                        $('#media-browser-grid').prepend($el);
                        if (_mediaBrowserMulti) {
                            $el.addClass('selected');
                            _mediaBrowserSelected.push({ id: data.media_id, url: data.url, alt: '' });
                            $('#bulk-count').text(_mediaBrowserSelected.length);
                            $('#media-browser-add-selected').prop('disabled', false);
                        }
                    }, function() {
                        failed.push(file.name);
                    });
                });
            }, Promise.resolve()).then(function() {
                $btn.prop('disabled', false).html('<i class="fas fa-upload mr-1"></i> Upload');
                input.value = '';
                document.getElementById('media-browser-scroll').scrollTop = 0;

                var msg = '';
                if (done) {
                    msg = '<i class="fas fa-check text-success mr-1"></i>' + done + ' uploaded — ' +
                        (_mediaBrowserMulti ? 'already selected; press <strong>Add Selected</strong> when you are ready.' : 'click ' + (done === 1 ? 'it' : 'one') + ' to use it.');
                }
                if (failed.length) {
                    msg += (msg ? '<br>' : '') + '<i class="fas fa-exclamation-triangle mr-1"></i>Could not upload ' + escHtml(failed.join(', ')) +
                        ' — pictures must be JPG, PNG, GIF or WebP and under 20 MB.';
                }
                mediaUploadStatus(msg, failed.length && !done ? 'error' : '');
            });
        });

        $('#block-edit-modal').on('hidden.bs.modal hidden.coreui.modal', function() {
            if (editorJsInstance) { try { editorJsInstance.destroy(); } catch(e) {} editorJsInstance = null; }
            // The iframe would otherwise sit there holding a whole rendered
            // page until the next block is opened.
            clearEditorPreviewPane();
            _htmlDoc = null;
            _htmlHasFields = false;
            _htmlHidden = [];
            _htmlMoveUnavailable = false;
            _htmlSelected = null;
            _htmlPartStyles = {};
            _blockHistory = newHistory();
            _blockEditTouched = false;
            _committingBlock = false;
            $('#save-block-btn').show();
        });

        // Auto-slug generation (only if slug not manually edited)
        $('#slug').on('input', function() {
            _slugManuallyEdited = true;
        });

        $('#title').on('input', function() {
            if (_slugManuallyEdited) return;
            var slug = $(this).val().toLowerCase()
                .replace(/[^a-z0-9\s-]/g, '')
                .replace(/\s+/g, '-')
                .replace(/-+/g, '-')
                .replace(/^-|-$/g, '');
            $('#slug').val(slug);
        });

        $(document).on('click', '.vela-undo-btn', function() { runUndo(); });
        $(document).on('click', '.vela-redo-btn', function() { runRedo(); });

        $(document).on('keydown', function(e) {
            if (!(e.ctrlKey || e.metaKey)) return;
            var key = (e.key || '').toLowerCase();
            if (key !== 'z' && key !== 'y') return;

            // A text box keeps the browser's own undo, which works letter by
            // letter and is what someone in the middle of a field means. The
            // wording typed straight into the preview is covered by this too:
            // it lives in another document, so those keystrokes never arrive
            // here, and its native undo raises the same input event an edit
            // does, which puts the wording back through the ordinary path.
            var target = e.target;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
                || target.isContentEditable)) return;

            e.preventDefault();
            if (key === 'y' || e.shiftKey) runRedo();
            else runUndo();
        });

        // Form submit: serialize rows to hidden input
        $('#page-form').on('submit', function() {
            $('#rows-json').val(collectData());
        });
    }

    /**
     * Adopt the ids the server assigned to rows and blocks that were new.
     *
     * Only relevant to a save that leaves the editor open: the placeholder ids
     * live on in the page, and saving again with them would create duplicates
     * of everything just written. Rows carry their id in the markup as well as
     * in the model, so both are updated; blocks are addressed by position, so
     * the model alone is enough. Nothing is re-rendered — the wording someone
     * is halfway through typing survives the save.
     */
    function applyIdMap(map) {
        if (!map) return;
        var rowMap   = map.rows   || {};
        var blockMap = map.blocks || {};

        rows.forEach(function(row) {
            var newRowId = rowMap[String(row.id)];
            if (newRowId !== undefined && newRowId !== row.id) {
                // .data() is read straight off these elements by the handlers,
                // and jQuery caches that on first read, so the attribute alone
                // would leave the stale id in play.
                $('[data-row-id="' + row.id + '"]')
                    .attr('data-row-id', newRowId)
                    .data('row-id', newRowId)
                    .data('rowId', newRowId);
                row.id = newRowId;
            }
            row.columns.forEach(function(col) {
                col.blocks.forEach(function(block) {
                    var newBlockId = blockMap[String(block.id)];
                    if (newBlockId !== undefined) block.id = newBlockId;
                });
            });
        });
    }

    // Closing the block dialog is the one way to lose work here without being
    // told: Cancel, the X, Escape and a click on the backdrop all throw away
    // everything typed, and none of it ever reached the page, so undo cannot
    // bring it back either.
    //
    // Bound out here, off document, rather than inside bindFormEvents(): these
    // are delegated, so they need neither the dialog to exist yet nor init() to
    // have finished, and a guard against losing work should not itself be lost
    // to an error raised somewhere earlier in setup.
    $(document)
        .on('hide.bs.modal hide.coreui.modal', '#block-edit-modal', function(e) {
            if (_committingBlock || !_blockEditTouched) return;

            // This close is always cancelled, whatever the answer turns out to
            // be. A native confirm hands focus back to the button that opened
            // it, and asking from inside the close means that button is inside
            // a dialog already on its way out — the browser then blocks the
            // aria-hidden it is about to be marked with, because focus is still
            // in there. Asking after this close has been called off, and
            // closing again once the answer is in, keeps the two apart.
            e.preventDefault();

            var modal = this;
            var message = (window.PageEditorConfig && PageEditorConfig.i18n
                && PageEditorConfig.i18n.discardBlockChanges)
                || 'Discard your changes to this block?';

            setTimeout(function() {
                if (!confirm(message)) return;      // staying, with the work intact

                // Answered: nothing left to warn about, so the second close
                // runs the ordinary path with no question in the middle of it.
                _blockEditTouched = false;
                $(modal).modal('hide');
            }, 0);
        })
        // Bootstrap marks the dialog aria-hidden as it closes. If focus is
        // still on something inside it — the close button that was just
        // clicked — the browser refuses, because hiding a focused element from
        // assistive technology would strand a screen reader inside a dialog
        // that is no longer there. Hand focus back to the page first.
        //
        // Runs after the guard above, and must: answering the confirm hands
        // focus straight back to the button that opened it, so a blur taken
        // before the question is undone by the time it is answered.
        .on('hide.bs.modal hide.coreui.modal', '#block-edit-modal', function(e) {
            // Staying open — the caret belongs wherever the work is.
            if (e.isDefaultPrevented()) return;

            var modal = this;

            // Deferred by a tick, and it has to be. While this event is still
            // running the dialog's focus trap is live: it answers any focus
            // landing outside by pulling it back onto the dialog itself, so a
            // blur taken here reads as "focus left" and gets undone — the
            // browser then reports the dialog, rather than the button, as the
            // thing being hidden out from under the focus. Bootstrap drops the
            // trap the moment this event returns, and only marks the dialog
            // aria-hidden after the fade, which leaves this tick free.
            setTimeout(function() {
                var focused = document.activeElement;
                if (focused && modal.contains(focused) && typeof focused.blur === 'function') {
                    focused.blur();
                }
            }, 0);
        })
        // A fresh dialog starts clean, and every close — kept or discarded —
        // ends the commit it was in.
        .on('shown.bs.modal shown.coreui.modal', '#block-edit-modal', function() {
            _blockEditTouched = false;
            _committingBlock = false;
        })
        .on('input change', '#block-edit-content', function() {
            _blockEditTouched = true;
        });

    // Expose public API
    window.PageEditor.init = init;
    window.PageEditor.collect = collectData;
    window.PageEditor.applyIdMap = applyIdMap;
    // Open dialog with work in it — not yet part of the page, so collect()
    // cannot see it and whatever guards the page needs to ask.
    window.PageEditor.blockEditorDirty = function() {
        return _blockEditTouched && $('#block-edit-modal').hasClass('show');
    };

})(jQuery);
