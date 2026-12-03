/**
 * Live Editor — frame bridge + selection layer (runs INSIDE the iframe).
 *
 * Phase 1: map every `data-fw-item-id` wrapper to its model item, draw hover /
 * selected outlines, relay select / edit intents to the shell.
 * Phase 2: swap a re-rendered item's HTML back into the canvas.
 *
 * Handshake: the shell's message listener can attach LATER than this iframe
 * loads (it waits on the heavy options runtime), so a single `frame-ready` can
 * be missed. We therefore keep announcing on an interval until the shell replies
 * with `init`. Messages are trusted by SOURCE-WINDOW identity (parent/iframe),
 * not by a brittle origin-string match, and sent with a permissive targetOrigin
 * since both documents are same-site by construction.
 */
/* global jQuery, _fwLiveEditorFrame */
( function ( $ ) {
	'use strict';

	// Capture errors early (before anything else runs) so the diagnostics HUD can
	// surface a conflicting plugin's exception even if it aborts our own init.
	var FRAME_ERRORS = [];
	function pushErr( msg ) { FRAME_ERRORS.push( String( msg ) ); if ( FRAME_ERRORS.length > 25 ) { FRAME_ERRORS.shift(); } }
	window.addEventListener( 'error', function ( e ) {
		pushErr( ( e.message || 'error' ) + ' @ ' + ( e.filename || '?' ).replace( /^.*\//, '' ) + ':' + ( e.lineno || 0 ) );
	}, true );
	window.addEventListener( 'unhandledrejection', function ( e ) {
		pushErr( 'promise: ' + ( ( e.reason && e.reason.message ) || e.reason || '?' ) );
	} );

	// Restore non-passive listeners for interactive events on this iframe document.
	// Some hosts/extensions globally force addEventListener passive, which breaks
	// preventDefault() for clicks, drags and key handling. Mirrors the shell's
	// <head> guard (the iframe is a separate document, so it needs its own).
	( function () {
		var orig  = EventTarget.prototype.addEventListener;
		var force = { click: 1, dblclick: 1, mousedown: 1, mouseup: 1, submit: 1, keydown: 1, keyup: 1, pointerdown: 1, pointermove: 1, pointerup: 1, pointercancel: 1, contextmenu: 1 };
		EventTarget.prototype.addEventListener = function ( type, listener, options ) {
			if ( force[ type ] ) {
				if ( options && typeof options === 'object' ) {
					if ( options.passive ) { options = Object.assign( {}, options, { passive: false } ); }
				} else {
					options = { capture: options === true, passive: false };
				}
			}
			return orig.call( this, type, listener, options );
		};
	} )();

	var NS    = 'fw-live-editor';
	var DEBUG = true;

	var LEAF_LABELS = {
		text_block:      'Text',
		special_heading: 'Heading',
		media_image:     'Image',
		button:          'Button',
		icon_box:        'Icon Box'
	};

	// Multi-text elements: which parts expose inline (double-click) editing, and the
	// att each writes back to. `editSel` (optional) = a child within the matched
	// element to actually edit (e.g. the overline's label span, so its marker
	// pseudo-elements aren't captured into innerHTML). Array order = fallback priority
	// when a double-click lands between the specific parts.
	var INLINE_PARTS = {
		special_heading: [
			{ sel: '.heading-title',    att: 'title' },
			{ sel: '.heading-overline', att: 'overline', editSel: '.heading-overline__label' },
			{ sel: '.heading-subtitle', att: 'subtitle' }
		],
		icon_box: [
			{ sel: '.icon-box__title',   att: 'title' },
			{ sel: '.icon-box__content', att: 'content' }
		],
		icon: [
			{ sel: '.list-title', att: 'title' }
		],
		blockquote: [
			{ sel: '.fw-bq__text',   att: 'quote' },
			// author may be wrapped in a link (source_url) — edit the <a> text so its
			// href is preserved; falls back to the span when there's no link.
			{ sel: '.fw-bq__author', att: 'author', editSel: 'a' },
			{ sel: '.fw-bq__role',   att: 'role' }
		],
		notification: [
			// The view now wraps the message in .alert__message in every layout; the
			// label is a <strong> (.alert__label when stacked, a direct child otherwise).
			{ sel: '.alert__message',                att: 'message' },
			{ sel: '.alert__label, .alert > strong', att: 'label' }
		],
		highlight_text: [
			{ sel: '.fw-hl__text',   att: 'text' },
			{ sel: '.fw-hl__prefix', att: 'prefix' },
			{ sel: '.fw-hl__suffix', att: 'suffix' }
		],
		badge: [
			{ sel: '.ap-pill__msg', att: 'message' },
			{ sel: '.ap-pill__tag', att: 'tag_text' }
		],
		call_to_action: [
			{ sel: '.fw-action-content h2', att: 'title' },        // h2 has no fixed class
			{ sel: '.fw-action-message',    att: 'message' },
			{ sel: '.fw-action-btn span',   att: 'button_label' }
		],
		// name h3 / job span have no fixed class — scope by their container.
		team_member: [
			{ sel: '.fw-team-name h3',   att: 'name' },
			{ sel: '.fw-team-name span', att: 'job' },
			{ sel: '.fw-team-text p',    att: 'desc' }
		],
		author_box: [
			// name may be a link to the author archive — edit the <a> text (keep href).
			{ sel: '.fw-ab__name', att: 'name', editSel: 'a' },
			{ sel: '.fw-ab__role', att: 'role' },
			{ sel: '.fw-ab__bio',  att: 'bio' }
		]
		// Intentionally NOT here (content edited via the options panel):
		//  - text-expander: visible/hidden content is tokenised + woven with the toggle.
		//  - flip-box: the back face is hidden until flipped + faces carry flip buttons,
		//    so inline editing is a poor fit.
	};
	// Legacy tag: 'badge' was 'announcement_pill' before the rename — same markup.
	INLINE_PARTS.announcement_pill = INLINE_PARTS.badge;

	// Shortcodes whose inline editing must NOT use the nearest-part fallback (it would
	// mis-target). team-member: has a photo area — a double-click there shouldn't fall
	// back to editing the name.
	var INLINE_STRICT = { team_member: true, author_box: true };

	function titleize( slug ) {
		return String( slug || 'Element' )
			.replace( /[_-]+/g, ' ' )
			.replace( /\b\w/g, function ( c ) { return c.toUpperCase(); } );
	}

	function labelFor( item ) {
		if ( ! item ) { return 'Element'; }
		if ( item.atts && typeof item.atts._le_label === 'string' && item.atts._le_label.trim() ) { return item.atts._le_label.trim(); }
		var t = item.type;
		if ( t === 'column' ) { return 'Column'; }
		if ( t === 'row' ) { return 'Row'; }
		// A flexbox reports its KIND, not the generic "Flexbox" — matching the palette tiles
		// (Section / Block / Flexbox / Grid) and the backend title. Mirrors the shell's labelFor().
		if ( t === 'flexbox' ) {
			var htag = ( item.atts && item.atts.html_tag ) || 'div';
			if ( htag === 'section' ) { return 'Section'; }
			var disp = ( item.atts && item.atts.display ) || 'flex';
			return disp === 'grid' ? 'Grid' : ( disp === 'block' ? 'Block' : 'Flexbox' );
		}
		if ( t === 'section' || /section$/.test( t ) ) { return 'Section'; }
		var sc = item.shortcode || t;
		return LEAF_LABELS[ sc ] || titleize( sc );
	}

	function isContainerType( t ) {
		return t === 'flexbox' || t === 'column' || t === 'row' || t === 'section' || t === 'container' || /section$/.test( t );
	}

	// Preview device → the responsive_hide ("Hide on") key that hides at that
	// breakpoint, plus a human label for the eye's tooltip.
	// "Hide on" keeps three ranges; the extra preview sizes (8e) fall inside them.
	var DEVICE_HIDE  = { desktop: 'hide-md', fullhd: 'hide-md', wide: 'hide-md', large: 'hide-md', laptop: 'hide-md', tablet: 'hide-sm', landscape: 'hide-xs', mobile: 'hide-xs' };
	var DEVICE_LABEL = { desktop: 'Desktop', fullhd: 'Desktop', wide: 'Desktop', large: 'Desktop', laptop: 'Desktop', tablet: 'Tablet', landscape: 'Mobile', mobile: 'Mobile' };

	/** Is `meta` hidden on `device`? Reads the responsive_hide map ({hide-md:true}). */
	function hiddenOnDevice( meta, device ) {
		var rh = meta && meta.responsiveHide;
		return !! ( rh && rh[ DEVICE_HIDE[ device ] || DEVICE_HIDE.desktop ] );
	}

	// The page-builder grid, expressed in SIXTIETHS (LCM of 12 and 5) so BOTH the
	// twelfths (1/12 … 12/12) AND the fifths (1/5, 2/5, 3/5, 4/5 = fw-col-sm-15/25/35/45,
	// = 20/40/60/80%) the backend builder supports are snap targets. Mirrors
	// framework/extensions/builder/config.php + frontend-grid.css. width60 -> { id, cls }.
	var WIDTH60 = {
		5:  { id: '1_12',  cls: 'fw-col-12 fw-col-sm-1' },
		10: { id: '1_6',   cls: 'fw-col-12 fw-col-sm-2' },
		12: { id: '1_5',   cls: 'fw-col-12 fw-col-sm-15' },
		15: { id: '1_4',   cls: 'fw-col-12 fw-col-sm-3' },
		20: { id: '1_3',   cls: 'fw-col-12 fw-col-sm-4' },
		24: { id: '2_5',   cls: 'fw-col-12 fw-col-sm-25' },
		25: { id: '5_12',  cls: 'fw-col-12 fw-col-sm-5' },
		30: { id: '1_2',   cls: 'fw-col-12 fw-col-sm-6' },
		35: { id: '7_12',  cls: 'fw-col-12 fw-col-sm-7' },
		36: { id: '3_5',   cls: 'fw-col-12 fw-col-sm-35' },
		40: { id: '2_3',   cls: 'fw-col-12 fw-col-sm-8' },
		45: { id: '3_4',   cls: 'fw-col-12 fw-col-sm-9' },
		48: { id: '4_5',   cls: 'fw-col-12 fw-col-sm-45' },
		50: { id: '5_6',   cls: 'fw-col-12 fw-col-sm-10' },
		55: { id: '11_12', cls: 'fw-col-12 fw-col-sm-11' },
		60: { id: '1_1',   cls: 'fw-col-12' }
	};
	// Snap targets, ascending (twelfths as multiples of 5, fifths as 12/24/36/48).
	var ALLOWED60 = [ 5, 10, 12, 15, 20, 24, 25, 30, 35, 36, 40, 45, 48, 50, 55, 60 ];

	/** Human label for a width60 — the reduced fraction id ("30" -> "1/2", "12" -> "1/5"). */
	function widthLabel( w60 ) {
		var g = WIDTH60[ w60 ];
		return g ? g.id.replace( '_', '/' ) : '';
	}

	/** Read a column element's current width in sixtieths from its grid classes. */
	function colWidth60( el ) {
		var m = ( el.className || '' ).match( /fw-col-sm-(\d+)/ );
		if ( m ) {
			var n = parseInt( m[ 1 ], 10 );
			if ( n === 15 ) { return 12; } // 1/5
			if ( n === 25 ) { return 24; } // 2/5
			if ( n === 35 ) { return 36; } // 3/5
			if ( n === 45 ) { return 48; } // 4/5
			if ( n >= 1 && n <= 12 ) { return n * 5; } // twelfths
		}
		return 60; // plain fw-col-12 (full) or fw-col (auto)
	}

	/** Replace a column element's grid classes with those for `w60`. */
	function applyColWidth( el, w60 ) {
		var g = WIDTH60[ w60 ];
		if ( ! g ) { return; }
		var kept = ( el.className || '' ).split( /\s+/ ).filter( function ( c ) {
			return c && c !== 'fw-col-12' && ! /^fw-col(-sm-\w+)?$/.test( c );
		} );
		g.cls.split( /\s+/ ).forEach( function ( c ) { kept.push( c ); } );
		el.className = kept.join( ' ' );
	}

	var fwLiveEditorFrame = {
		config: window._fwLiveEditorFrame || {},

		model: null,
		index: {},
		els:   {},
		hoverEl:  null,
		activeEl: null,
		activeId: null,
		device:   'desktop',
		rafPending: false,
		announceTimer: null,
		announceTries: 0,
		started: false,

		log: function () {
			if ( DEBUG && window.console && window.console.log ) {
				var a = Array.prototype.slice.call( arguments );
				a.unshift( '[fw-le-frame]' );
				console.log.apply( console, a );
			}
		},

		init: function () {
			this.log( 'init', { postId: this.config.postId, href: window.location.href, hasParent: window.parent !== window } );

			// Always-on pointer probe for diagnostics — independent of bindEvents() so
			// it still reports even if selection binding fails. If moveCount stays 0
			// while the user moves over the canvas, pointer events aren't reaching this
			// document (an overlay / iframe interception), not a stamp problem.
			var dself = this;
			this._moveCount = 0;
			this._lastMove  = '';
			document.addEventListener( 'mousemove', function ( e ) {
				dself._moveCount++;
				var t = e.target;
				if ( t && t.tagName ) {
					var cls = ( typeof t.className === 'string' && t.className )
						? '.' + t.className.split( /\s+/ ).slice( 0, 2 ).join( '.' ) : '';
					dself._lastMove = t.tagName.toLowerCase() + cls;
				}
			}, true );

			window.addEventListener( 'message', this.onMessage.bind( this ), false );
			document.documentElement.classList.add( 'fw-le-frame-ready' );
			if ( document.body ) { document.body.classList.add( 'fw-live-editor-frame-active' ); }

			// Announce now, then keep announcing until the shell sends `init`.
			var self = this;
			this.announce();
			this.announceTimer = window.setInterval( function () {
				self.announceTries++;
				if ( self.announceTries >= 80 ) { // ~20s safety cap
					self.log( 'giving up announcing after', self.announceTries, 'tries' );
					window.clearInterval( self.announceTimer );
					self.announceTimer = null;
					return;
				}
				self.announce();
			}, 250 );
		},

		announce: function () {
			this.toShell( 'frame-ready', {
				postId: this.config.postId || 0,
				href:   window.location.href
			} );
		},

		/* ---- messaging -------------------------------------------------- */

		/** Classes panel (8f), "where it comes from": for the selected element, which rule sets each common property,
		 *  named by its source (a class, a preset, the element's own settings, the theme). Reads the page's own
		 *  stylesheets (cross-origin ones are skipped), picks the winner by !important, specificity and order. */
		classOrigins: function ( id ) {
			var item = document.querySelector( '[data-fw-item-id="' + id + '"]' );
			if ( ! item ) { return []; }
			var el = item;
			if ( ! /(^|\s)(c-|boxp-|btn-|iconb-|imgs-|section--)/.test( el.className || '' ) ) {
				el = item.querySelector( '[class*="c-"], [class*="boxp-"], .btn, [class*="iconb-"], [class*="imgs-"]' ) || item;
			}
			var PROPS = [ 'color', 'background-color', 'background-image', 'padding-top', 'padding-left', 'margin-top', 'margin-bottom', 'border-top-width', 'border-top-color', 'border-top-left-radius', 'box-shadow', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'max-width', 'opacity' ];
			var SHORT = { 'padding-top': 'padding', 'padding-left': 'padding', 'margin-top': 'margin', 'margin-bottom': 'margin', 'border-top-width': 'border-width', 'border-top-color': 'border-color', 'border-top-left-radius': 'border-radius', 'background-image': 'background' };
			var spec = function ( sel ) {
				var s = sel.replace( /::?[a-z-]+\([^)]*\)/g, '' );
				var a = ( s.match( /#[\w-]+/g ) || [] ).length;
				var b = ( s.match( /\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g ) || [] ).length;
				var c = ( s.replace( /[#.:][\w-]+|\[[^\]]+\]/g, ' ' ).match( /(^|[\s>+~])[a-z][\w-]*/gi ) || [] ).length;
				return a * 10000 + b * 100 + c;
			};
			var source = function ( sel, sheet ) {
				var m;
				if ( ( m = sel.match( /\.c-([a-z0-9-]+)(?![\s\S]*\.c-)/ ) ) ) { return { kind: 'class', name: m[ 1 ] }; }
				if ( ( m = sel.match( /\.boxp-([a-z0-9_-]+)/ ) ) ) { return { kind: 'preset', label: 'Box preset', name: m[ 1 ] }; }
				if ( ( m = sel.match( /\.btn-(?!outline)([a-z0-9_-]+)/ ) ) ) { return { kind: 'preset', label: 'Button preset', name: m[ 1 ] }; }
				if ( ( m = sel.match( /\.iconb-([a-z0-9_-]+)/ ) ) ) { return { kind: 'preset', label: 'Icon badge preset', name: m[ 1 ] }; }
				if ( ( m = sel.match( /\.imgs-([a-z0-9_-]+)/ ) ) ) { return { kind: 'preset', label: 'Image style', name: m[ 1 ] }; }
				if ( ( m = sel.match( /\.section--(?!gap|cw|cols|rev)([a-z0-9_-]+)/ ) ) ) { return { kind: 'preset', label: 'Section style', name: m[ 1 ] }; }
				if ( /\.(fx-|u[0-9a-f]{6,}|fw-mode-)/.test( sel ) ) { return { kind: 'own', label: 'This element’s settings' }; }
				var href = ( sheet && sheet.href ) || '';
				if ( /presets-[0-9a-f]+\.css|unysonplus-generated/.test( href ) ) { return { kind: 'theme', label: 'Theme Settings' }; }
				return { kind: 'theme', label: href ? 'Theme / plugin CSS' : 'Page CSS' };
			};
			var best = {}, order = 0;
			var visit = function ( rules, sheet ) {
				for ( var i = 0; i < rules.length; i++ ) {
					var r = rules[ i ];
					if ( r.cssRules && ! r.selectorText ) { // @media / @supports
						if ( ! r.media || window.matchMedia( r.media.mediaText ).matches ) { try { visit( r.cssRules, sheet ); } catch ( e ) {} }
						continue;
					}
					if ( ! r.selectorText || ! r.style ) { continue; }
					var parts = r.selectorText.split( ',' ), hit = null;
					for ( var k = 0; k < parts.length; k++ ) {
						try { if ( el.matches( parts[ k ].trim() ) ) { if ( ! hit || spec( parts[ k ] ) > spec( hit ) ) { hit = parts[ k ].trim(); } } } catch ( e ) {}
					}
					if ( ! hit ) { continue; }
					order++;
					for ( var p = 0; p < PROPS.length; p++ ) {
						var name = PROPS[ p ], val = r.style.getPropertyValue( name ), pname = name;
						// A shorthand holding var() leaves its longhands empty: read the shorthand then.
						if ( ! val && SHORT[ name ] ) { val = r.style.getPropertyValue( SHORT[ name ] ); pname = SHORT[ name ]; }
						if ( ! val ) { continue; }
						var imp = r.style.getPropertyPriority( pname ) === 'important';
						var score = ( imp ? 1e9 : 0 ) + spec( hit ) * 1e4 + order;
						if ( ! best[ name ] || score >= best[ name ].score ) { best[ name ] = { score: score, sel: hit, sheet: sheet }; }
					}
				}
			};
			for ( var si = 0; si < document.styleSheets.length; si++ ) {
				var sh = document.styleSheets[ si ];
				if ( sh.ownerNode && /^fw-live-editor-frame/.test( sh.ownerNode.id || '' ) ) { continue; }
				try { visit( sh.cssRules, sh ); } catch ( e ) { /* cross-origin */ }
			}
			var cs = window.getComputedStyle( el ), out = [], seen = {};
			PROPS.forEach( function ( name ) {
				var label = SHORT[ name ] || name;
				if ( seen[ label ] ) { return; }
				var b = best[ name ];
				if ( el.style && el.style.getPropertyValue( name ) ) { b = { sel: 'style', inline: true }; }
				if ( ! b ) { return; }
				seen[ label ] = 1;
				out.push( { prop: label, value: cs.getPropertyValue( name ), selector: b.sel, from: b.inline ? { kind: 'own', label: 'This element’s settings' } : source( b.sel, b.sheet ) } );
			} );
			return out;
		},

		toShell: function ( type, payload ) {
			if ( window.parent && window.parent !== window ) {
				if ( type !== 'diag' ) { this.log( 'send → shell', type ); } // diag: high-frequency poll
				window.parent.postMessage( { ns: NS, type: type, payload: payload }, '*' );
			} else {
				this.log( 'no parent window to message' );
			}
		},

		onMessage: function ( ev ) {
			var data = ev.data;
			if ( ! data || data.ns !== NS ) { return; }
			if ( ev.source !== window.parent ) {
				this.log( 'drop message (unexpected source)', data.type );
				return;
			}

			if ( data.type !== 'add-dragover' ) { this.log( 'recv', data.type, 'origin:', ev.origin ); } // high-frequency: skip

			if ( data.type === 'init' ) {
				if ( this.announceTimer ) {
					window.clearInterval( this.announceTimer );
					this.announceTimer = null;
				}
				if ( this.started ) { return; } // ignore duplicate inits
				this.started = true;

				this.model = ( data.payload && data.payload.model ) || [];
				this.buildIndex( this.model, null );
				this.buildOverlay();
				this.bindEvents();
				this._eventsBound = true;
				this.markEmptyColumns();
				this.ensureAddSectionZone();
				this.ensureSectionAddColZones();
				this.refreshHiddenMarks();
				this.setupChromeTags();
				this.log( 'started; indexed', Object.keys( this.index ).length, 'items' );
			} else if ( data.type === 'replace' ) {
				this.replaceItem( data.payload );
			} else if ( data.type === 'sync-model' ) {
				// Structural change in the shell: rebuild the selection index so
				// new ids are selectable and removed ids drop out. DOM is updated
				// separately via insert-after / remove.
				this.model = ( data.payload && data.payload.model ) || [];
				this.index = {};
				this.buildIndex( this.model, null );
				this.ensureAddSectionZone();
				this.ensureSectionAddColZones();
				this.refreshHiddenMarks();
			} else if ( data.type === 'insert-after' ) {
				this.insertAfter( data.payload );
			} else if ( data.type === 'insert-element' ) {
				this.insertElement( data.payload );
			} else if ( data.type === 'insert-section' ) {
				this.insertSection( data.payload );
			} else if ( data.type === 'render-page' ) {
				this.renderPage( data.payload );
			} else if ( data.type === 'set-device' ) {
				this.device = ( data.payload && data.payload.device ) || 'desktop';
				this.refreshHiddenMarks();
			} else if ( data.type === 'paste-state' ) {
				this.hasClipboard = !! ( data.payload && data.payload.has );
			} else if ( data.type === 'settings-paste-state' ) {
				this.hasSettingsClipboard = !! ( data.payload && data.payload.has );
			} else if ( data.type === 'ai-ready' ) {
				// The AI Assistant extension is active — reveal the per-element
				// "Ask AI" button on the selection toolbar.
				if ( this.els && this.els.aiBtn ) { this.els.aiBtn.style.display = ''; }
				this.aiReady = true;
			} else if ( data.type === 'collab-pins' ) {
				this.collabPins = ( data.payload && data.payload.pins ) || [];
				this.drawCollab();
			} else if ( data.type === 'collab-presence' ) {
				this.collabUsers = ( data.payload && data.payload.users ) || [];
				this.drawCollab();
			} else if ( data.type === 'class-css' ) {
				// Classes panel (8f): the class CSS while it is being edited, ahead of the saved stylesheet.
				var cst = document.getElementById( 'fw-le-class-css' );
				if ( ! cst ) { cst = document.createElement( 'style' ); cst.id = 'fw-le-class-css'; document.head.appendChild( cst ); }
				cst.textContent = String( ( data.payload && data.payload.css ) || '' );
				window.setTimeout( this.reflow ? this.reflow.bind( this ) : function () {}, 30 );
			} else if ( data.type === 'class-origins' ) {
				this.toShell( 'class-origins', { id: data.payload && data.payload.id, list: this.classOrigins( data.payload && data.payload.id ) } );
			} else if ( data.type === 'toggle-wireframe' ) {
				this.applyWireframe( data.payload && data.payload.on );
			} else if ( data.type === 'contrast' ) {
				this.computeContrast( data.payload && data.payload.id );
			} else if ( data.type === 'toggle-boxmodel' ) {
				this.applyBoxModel( data.payload && data.payload.on );
			} else if ( data.type === 'reflow' ) {
				this.reposition();
			} else if ( data.type === 'upw-timeline' ) {
				// Page timelines (the Animate workspace): played by the visitor runtime.
				if ( window.upwTimeline ) { window.upwTimeline.command( data.payload ); }
			} else if ( data.type === 'set-animate' ) {
				// Animate workspace: clicks only select; no inline editing, dragging, deleting or element buttons.
				this.animating = !! ( data.payload && data.payload.on );
				document.documentElement.classList.toggle( 'fw-le-animating', this.animating );
			} else if ( data.type === 'select-item' ) {
				this.focusItem( data.payload && data.payload.id, ! data.payload || data.payload.scroll !== false );
			} else if ( data.type === 'hover-item' ) {
				this.hoverFromShell( data.payload && data.payload.id );
			} else if ( data.type === 'apply-hidden' ) {
				this.applyHiddenMark( data.payload && data.payload.id );
			} else if ( data.type === 'move-section' ) {
				this.moveSection( data.payload );
			} else if ( data.type === 'add-dragover' ) {
				this.pointerAddOver( data.payload );
			} else if ( data.type === 'add-drop' ) {
				this.pointerAddDrop( data.payload );
			} else if ( data.type === 'add-dragend' ) {
				this.addDropTarget = null;
				this.els.dropline.style.display = 'none';
			} else if ( data.type === 'remove' ) {
				this.removeItem( data.payload );
			} else if ( data.type === 'diag-request' ) {
				this.toShell( 'diag', this.collectDiag() );
			}
		},

		/* ---- diagnostics ------------------------------------------------ */

		// Snapshot of the canvas state the shell's debug HUD renders. The decisive
		// numbers: domStamps (data-fw-item-id elements actually in the markup) and
		// matched (those whose id is in the model index). 0 stamps ⇒ edit-render
		// markup missing; stamps but matched 0 ⇒ id mismatch; matched but moveCount
		// 0 ⇒ pointer events intercepted.
		collectDiag: function () {
			var domEls = document.querySelectorAll( '[data-fw-item-id]' );
			var domIds = [], matched = 0, orphan = [];
			for ( var i = 0; i < domEls.length; i++ ) {
				var id = domEls[ i ].getAttribute( 'data-fw-item-id' );
				domIds.push( id );
				if ( this.index[ id ] ) { matched++; }
				else if ( orphan.length < 5 ) { orphan.push( id ); }
			}
			var indexIds = Object.keys( this.index || {} );
			return {
				version:        ( this.config && this.config.version ) || '?',
				started:        !! this.started,
				eventsBound:    !! this._eventsBound,
				overlayPresent: !! document.getElementById( 'fw-le-overlay' ),
				modelLen:       ( this.model && this.model.length ) || 0,
				indexed:        indexIds.length,
				domStamps:      domEls.length,
				matched:        matched,
				orphanDomIds:   orphan,
				sampleDomIds:   domIds.slice( 0, 5 ),
				sampleIndexIds: indexIds.slice( 0, 5 ),
				moveCount:      this._moveCount || 0,
				lastMove:       this._lastMove || '',
				bodyClass:      document.body ? document.body.className : '',
				docTitle:       document.title,
				// Server-side render facts (printed by PHP into this document) — the
				// decisive evidence for why stamps are missing.
				serverDiag:     window._fwLeServerDiag || null,
				// DOM structure of the first 2 sections (tag/classes/display/item-type)
				// so editor-chrome placement (e.g. the Add Column zone) can be reasoned
				// about against the ACTUAL theme markup instead of guessed.
				sectionTrees:   this.collectSectionTrees(),
				errors:         FRAME_ERRORS.slice()
			};
		},

		collectSectionTrees: function () {
			var trees = [], count = 0;
			var all = document.querySelectorAll( '[data-fw-item-id]' );
			for ( var i = 0; i < all.length && count < 2; i++ ) {
				var m = this.index[ all[ i ].getAttribute( 'data-fw-item-id' ) ];
				if ( ! m || ! /section$/.test( m.type || '' ) ) { continue; }
				count++;
				var lines = [];
				this.domTree( all[ i ], 0, 5, lines, '' );
				trees.push( lines.join( '\n' ) );
			}
			return trees;
		},

		// Compact recursive dump: tag.classes {display, flex-wrap, align-items} <item-type>
		// and a marker on the injected Add Column zone, so its placement is visible.
		domTree: function ( node, depth, maxDepth, lines, prefix ) {
			if ( ! node || node.nodeType !== 1 || depth > maxDepth ) { return; }
			var cs  = window.getComputedStyle ? getComputedStyle( node ) : {};
			var id  = node.getAttribute && node.getAttribute( 'data-fw-item-id' );
			var type = ( id && this.index[ id ] ) ? this.index[ id ].type : '';
			var cls = ( node.className && typeof node.className === 'string' )
				? '.' + node.className.trim().split( /\s+/ ).slice( 0, 3 ).join( '.' ) : '';
			var box = '{d:' + ( cs.display || '?' ) +
				( cs.flexWrap && cs.flexWrap !== 'nowrap' ? ',wrap' : '' ) +
				( cs.display === 'flex' && cs.alignItems ? ',ai:' + cs.alignItems : '' ) + '}';
			lines.push( prefix + node.tagName.toLowerCase() + cls + ' ' + box +
				( type ? ' <' + type + '>' : '' ) +
				( node.classList && node.classList.contains( 'fw-le-addcol-zone' ) ? '  <-- ADD COLUMN ZONE' : '' ) );
			// Don't recurse into editor chrome.
			if ( node.classList && ( node.classList.contains( 'fw-le-addcol-zone' ) ||
				node.classList.contains( 'fw-le-add-section-zone' ) ) ) { return; }
			for ( var i = 0; i < node.children.length && i < 12; i++ ) {
				this.domTree( node.children[ i ], depth + 1, maxDepth, lines, prefix + '  ' );
			}
		},

		/* Pointer-relayed drag-to-add (coords are iframe-viewport relative). */
		pointerAddOver: function ( p ) {
			if ( ! p ) { return; }
			var t = this.leafDropAt( p.x, p.y, null );
			this.addDropTarget = t;
			if ( t ) { this.showLeafDropline( t.col, t.before, t.leaves ); }
			else { this.els.dropline.style.display = 'none'; }
		},

		pointerAddDrop: function ( p ) {
			if ( ! p ) { return; }
			var t = this.leafDropAt( p.x, p.y, null );
			this.els.dropline.style.display = 'none';
			this.addDropTarget = null;
			this.log( 'add-drop', { tag: p.tag, col: t && t.col && t.col.getAttribute( 'data-fw-item-id' ) } );
			if ( ! t || ! t.col ) { return; }
			this.toShell( 'add-element', {
				tag:            p.tag,
				targetParentId: t.col.getAttribute( 'data-fw-item-id' ),
				beforeId:       t.before ? t.before.getAttribute( 'data-fw-item-id' ) : null
			} );
		},

		/** Insert a duplicated item's HTML right after its source, then select it. */
		insertAfter: function ( payload ) {
			if ( ! payload || ! payload.afterId || ! payload.id ) { return; }
			var ref = document.querySelector( '[data-fw-item-id="' + payload.afterId + '"]' );
			if ( ! ref ) { this.log( 'insert-after: ref not found', payload.afterId ); return; }

			var tmp = document.createElement( 'div' );
			tmp.innerHTML = String( payload.html || '' ).trim();
			var nu = tmp.firstElementChild;
			if ( ! nu ) { return; }

			ref.parentNode.insertBefore( nu, ref.nextSibling );
			this.ensureSelectable( nu );
			this.select( nu, payload.id );
		},

		/** Remove a deleted item's element + clear selection/hover if it was active. */
		removeItem: function ( payload ) {
			if ( ! payload || ! payload.id ) { return; }
			var el = document.querySelector( '[data-fw-item-id="' + payload.id + '"]' );
			if ( ! el ) { return; }
			if ( this.activeEl === el || this.activeId === payload.id ) { this.clearSelection(); }
			if ( this.hoverEl === el ) { this.hoverEl = null; this.els.hoverBox.style.display = 'none'; }
			el.parentNode.removeChild( el );
			this.markEmptyColumns();
			this.ensureAddSectionZone();
		},

		clearSelection: function () {
			this.activeEl = null;
			this.activeId = null;
			if ( this.els.activeBox ) { this.els.activeBox.style.display = 'none'; }
			if ( this.els.resize ) { this.els.resize.style.display = 'none'; }
			this.toShell( 'select', { id: null, type: null, label: '' } );
		},

		/* ---- inline text editing (double-click) ------------------------ */

		onDblClick: function ( e ) {
			if ( this.editing || this.animating ) { return; }
			var hit = this.selectableFrom( e.target );
			if ( ! hit ) { return; }
			var meta = this.index[ hit.id ];
			if ( ! meta ) { return; }

			if ( meta.shortcode === 'text_block' ) {
				this.enterInlineEdit( hit.el, hit.id ); // whole element = one text att
			} else if ( INLINE_PARTS[ meta.shortcode ] ) {
				// Multi-text elements: edit just the part the double-click landed on.
				// `strict` disables the nearest-part fallback (used where a fallback
				// could mis-target — e.g. notification's bare-text default message).
				var part = this.partFrom( e.target, hit.el, INLINE_PARTS[ meta.shortcode ], INLINE_STRICT[ meta.shortcode ] );
				if ( part ) { this.enterInlineEdit( part.el, hit.id, part.att, hit.el ); }
			} else if ( meta.shortcode === 'media_image' ) {
				this.toShell( 'edit-image', { id: hit.id } ); // open the media picker
			}
		},

		// Resolve which text part a double-click landed on (see INLINE_PARTS). Walks up
		// from the click target to the item root, matching each part's selector. Unless
		// `strict`, it also falls back to the first present part when the click missed a
		// specific one (nice for headings; wrong where a bare-text field has no element).
		partFrom: function ( target, root, parts, strict ) {
			var node = target, i, found;
			while ( node && node !== root.parentNode ) {
				if ( node.matches ) {
					for ( i = 0; i < parts.length; i++ ) {
						if ( node.matches( parts[ i ].sel ) ) {
							return {
								el:  parts[ i ].editSel ? ( node.querySelector( parts[ i ].editSel ) || node ) : node,
								att: parts[ i ].att
							};
						}
					}
				}
				node = node.parentNode;
			}
			if ( strict ) { return null; }
			for ( i = 0; i < parts.length; i++ ) {
				found = root.querySelector( parts[ i ].sel );
				if ( found ) {
					return {
						el:  parts[ i ].editSel ? ( found.querySelector( parts[ i ].editSel ) || found ) : found,
						att: parts[ i ].att
					};
				}
			}
			return null;
		},

		enterInlineEdit: function ( el, id, att, root ) {
			var self = this;
			this.editing = { el: el, id: id, att: att || 'text', root: root || el };

			this.els.activeBox.style.display = 'none';
			this.els.hoverBox.style.display = 'none';

			el.setAttribute( 'contenteditable', 'true' );
			el.classList.add( 'fw-le-editing' );
			el.focus();

			this.editing.onBlur = function () { self.exitInlineEdit(); };
			this.editing.onKey = function ( ev ) {
				if ( ev.key === 'Escape' ) { ev.preventDefault(); el.blur(); }
			};
			el.addEventListener( 'blur', this.editing.onBlur );
			el.addEventListener( 'keydown', this.editing.onKey );

			this.log( 'inline edit', id );
		},

		exitInlineEdit: function () {
			var ed = this.editing;
			if ( ! ed ) { return; }
			this.editing = null;

			ed.el.removeEventListener( 'blur', ed.onBlur );
			ed.el.removeEventListener( 'keydown', ed.onKey );
			ed.el.removeAttribute( 'contenteditable' );
			ed.el.classList.remove( 'fw-le-editing' );

			// trim(): heading lines are printed with template indentation around the
			// value, so the contenteditable innerHTML picks up leading/trailing
			// whitespace we don't want persisted into the att.
			this.toShell( 'update-text', { id: ed.id, att: ed.att, text: ed.el.innerHTML.trim() } );
			this.select( ed.root, ed.id );
		},

		/* ---- column resize (drag the right edge, 12-col grid) ---------- */

		startColResize: function ( e ) {
			if ( ! this.activeEl ) { return; }
			var meta = this.index[ this.activeId ] || {};
			if ( meta.type !== 'column' ) { return; }
			e.preventDefault();
			e.stopPropagation();

			var col = this.activeEl;
			var row = col.parentNode;

			// Adjacent column to the right (within the same row): it compensates so
			// the row stays balanced (a true divider drag). None → resize alone.
			var sib = col.nextElementSibling;
			while ( sib && ! ( sib.nodeType === 1 && sib.hasAttribute( 'data-fw-item-id' ) &&
				( this.index[ sib.getAttribute( 'data-fw-item-id' ) ] || {} ).type === 'column' ) ) {
				sib = sib.nextElementSibling;
			}

			var self = this;
			var r = this.colResize = {
				col:     col,
				id:      this.activeId,
				sib:     sib || null,
				sibId:   sib ? sib.getAttribute( 'data-fw-item-id' ) : null,
				startW60: colWidth60( col ),
				rowRect: row.getBoundingClientRect(),
				colLeft: col.getBoundingClientRect().left,
				curW:    0
			};
			r.combined = r.startW60 + ( sib ? colWidth60( sib ) : 0 );

			r.move = function ( ev ) { self.onColResizeMove( ev ); };
			r.up   = function ( ev ) { self.onColResizeUp( ev ); };
			window.addEventListener( 'pointermove', r.move, true );
			window.addEventListener( 'pointerup', r.up, true );
			window.addEventListener( 'pointercancel', r.up, true );

			document.documentElement.classList.add( 'fw-le-col-resizing' );
			this.els.resize.style.display = 'none';
			this.els.activeBox.style.display = 'none';
			this.els.hoverBox.style.display = 'none';
		},

		onColResizeMove: function ( e ) {
			var r = this.colResize;
			if ( ! r ) { return; }
			e.preventDefault();

			var pos = ( e.clientX - r.colLeft ) / r.rowRect.width * 60;

			if ( r.sib ) {
				// Snap to the (col, sib) pair — BOTH must be real grid widths — whose col
				// is nearest the cursor. Fifths thus appear only where the sibling can also
				// take a real width (e.g. a full row: 1/5<->4/5, 2/5<->3/5), never leaving the
				// sibling at an unrepresentable size.
				var best = null, bestD = Infinity, i, w, sib60, d;
				for ( i = 0; i < ALLOWED60.length; i++ ) {
					w = ALLOWED60[ i ]; sib60 = r.combined - w;
					if ( ! WIDTH60[ w ] || ! WIDTH60[ sib60 ] ) { continue; }
					d = Math.abs( w - pos );
					if ( d < bestD ) { bestD = d; best = w; }
				}
				if ( best === null ) { return; }
				r.curW    = best;
				r.curSibW = r.combined - best;
				applyColWidth( r.col, r.curW );
				applyColWidth( r.sib, r.curSibW );
			} else {
				var b = null, bd = Infinity, j, w2, d2;
				for ( j = 0; j < ALLOWED60.length; j++ ) {
					w2 = ALLOWED60[ j ]; d2 = Math.abs( w2 - pos );
					if ( d2 < bd ) { bd = d2; b = w2; }
				}
				r.curW = b;
				applyColWidth( r.col, r.curW );
			}

			this.showResizeTip( e.clientX, e.clientY, r );
		},

		onColResizeUp: function () {
			var r = this.colResize;
			if ( ! r ) { return; }
			window.removeEventListener( 'pointermove', r.move, true );
			window.removeEventListener( 'pointerup', r.up, true );
			window.removeEventListener( 'pointercancel', r.up, true );
			this.colResize = null;

			document.documentElement.classList.remove( 'fw-le-col-resizing' );
			if ( this.els.resizeTip ) { this.els.resizeTip.style.display = 'none'; }

			// Commit only on a real change.
			if ( r.curW && r.curW !== r.startW60 && WIDTH60[ r.curW ] ) {
				var payload = { id: r.id, width: WIDTH60[ r.curW ].id };
				if ( r.sib && r.curSibW && WIDTH60[ r.curSibW ] ) {
					payload.siblingId    = r.sibId;
					payload.siblingWidth = WIDTH60[ r.curSibW ].id;
				}
				this.toShell( 'resize-column', payload );
			}

			this.select( r.col, r.id ); // redraw overlay + reposition grip
		},

		showResizeTip: function ( x, y, r ) {
			var tip = this.els.resizeTip;
			if ( ! tip ) { return; }
			tip.style.display = 'block';
			tip.style.left = ( x + 14 ) + 'px';
			tip.style.top  = ( y - 10 ) + 'px';
			tip.textContent = r.sib
				? ( widthLabel( r.curW ) + '  ·  ' + widthLabel( r.curSibW ) )
				: widthLabel( r.curW );
		},

		/* ---- drag to reorder (Phase B) --------------------------------- */

		startDrag: function ( e ) {
			if ( ! this.activeEl || this.animating ) { return; }
			e.preventDefault();
			e.stopPropagation();

			var self = this;
			var meta = this.index[ this.activeId ] || {};
			var d = this.drag = {
				el:             this.activeEl,
				id:             this.activeId,
				container:      this.activeEl.parentNode,
				isLeaf:         ! isContainerType( meta.type ),
				isColumn:       meta.type === 'column',
				parentId:       meta.parentId || null,
				targetParentId: meta.parentId || null,
				startX:         e.clientX,
				startY:         e.clientY,
				started:        false,
				before:         null
			};
			d.move = function ( ev ) { self.onDragMove( ev ); };
			d.up   = function ( ev ) { self.onDragUp( ev ); };
			window.addEventListener( 'pointermove', d.move, true );
			window.addEventListener( 'pointerup', d.up, true );
			window.addEventListener( 'pointercancel', d.up, true );
		},

		beginDrag: function () {
			var d = this.drag;
			d.started = true;

			var rect = d.el.getBoundingClientRect();
			d.cloneBaseLeft = rect.left;
			d.cloneBaseTop  = rect.top;
			d.flipped = [];

			// A lifted clone follows the cursor (by delta from the grab point); the
			// original element becomes a faded placeholder gap that slides to the drop
			// position while siblings FLIP-animate out of the way.
			var clone = d.clone = d.el.cloneNode( true );
			clone.removeAttribute( 'data-fw-item-id' );
			var inner = clone.querySelectorAll( '[data-fw-item-id]' );
			for ( var i = 0; i < inner.length; i++ ) { inner[ i ].removeAttribute( 'data-fw-item-id' ); }
			clone.classList.add( 'fw-le-drag-clone' );
			clone.style.cssText = 'position:fixed; margin:0; left:' + rect.left + 'px; top:' + rect.top +
				'px; width:' + rect.width + 'px; pointer-events:none; z-index:2147483002;';
			document.body.appendChild( clone );

			d.el.classList.add( 'fw-le-dragging' );        // pointer-events:none for elementFromPoint
			d.el.classList.add( 'fw-le-drag-placeholder' ); // styled as a gap
			d.el.style.height = rect.height + 'px';        // keep the gap's size when content hides

			this.els.activeBox.style.display = 'none';
			this.els.hoverBox.style.display = 'none';
			document.documentElement.classList.add( 'fw-le-drag-active' );
		},

		detectHorizontal: function ( siblings ) {
			var real = siblings.filter( function ( s ) { return true; } );
			if ( real.length < 2 ) {
				// Single item: fall back to the container's flex direction.
				var cs = window.getComputedStyle( this.drag.container );
				return cs.display.indexOf( 'flex' ) !== -1 && cs.flexDirection.indexOf( 'row' ) === 0;
			}
			var a = real[ 0 ].getBoundingClientRect(), b = real[ 1 ].getBoundingClientRect();
			return Math.abs( a.top - b.top ) < Math.min( a.height, b.height ) / 2;
		},

		onDragMove: function ( e ) {
			var d = this.drag;
			if ( ! d ) { return; }
			if ( ! d.started ) {
				if ( Math.abs( e.clientX - d.startX ) + Math.abs( e.clientY - d.startY ) < 5 ) { return; }
				this.beginDrag();
			}
			e.preventDefault();

			// Clone follows the cursor.
			d.clone.style.left = ( d.cloneBaseLeft + ( e.clientX - d.startX ) ) + 'px';
			d.clone.style.top  = ( d.cloneBaseTop + ( e.clientY - d.startY ) ) + 'px';

			// Resolve where the placeholder should sit, then slide it there.
			var t = null;
			if ( d.isLeaf ) {
				var lt = this.leafDropAt( e.clientX, e.clientY, d.el );
				if ( lt && lt.col ) {
					var parent = lt.before ? lt.before.parentNode
						: ( lt.leaves.length ? lt.leaves[ lt.leaves.length - 1 ].parentNode : lt.col );
					t = { parent: parent, before: lt.before };
				}
			} else if ( d.isColumn ) {
				var ct = this.columnDropAt( e.clientX, e.clientY, d.el );
				if ( ct && ct.nestColEl ) {
					// Nesting: don't slide the placeholder into the target (there is
					// no inner row yet — it's synthesized server-side on drop). Just
					// highlight the target column; the canvas re-renders on drop.
					d.nestColEl = ct.nestColEl;
					this.setNestTarget( ct.nestColEl );
					this.els.dropline.style.display = 'none';
					t = null;
				} else if ( ct ) {
					d.nestColEl = null;
					this.setNestTarget( null );
					t = { parent: ct.rowEl, before: ct.before };
				}
			} else {
				t = this.sectionDropAt( e.clientY, d.el );
			}
			if ( t && t.parent ) { this.reorderPlaceholder( t.parent, t.before ); }
		},

		/** Slide the placeholder into { parent, before }, FLIP-animating the
		 *  source + target containers' children so they move out of the way. */
		reorderPlaceholder: function ( parent, before ) {
			var d = this.drag;
			if ( before === d.el ) { before = null; }
			if ( d.el.parentNode === parent && d.el.nextElementSibling === ( before || null ) ) { return; }

			var affected = [];
			var add = function ( p ) {
				if ( ! p ) { return; }
				for ( var i = 0; i < p.children.length; i++ ) {
					if ( affected.indexOf( p.children[ i ] ) === -1 ) { affected.push( p.children[ i ] ); }
				}
			};
			add( d.el.parentNode );
			add( parent );

			var firsts = affected.map( function ( el ) { return { el: el, r: el.getBoundingClientRect() }; } );
			parent.insertBefore( d.el, before || null );

			var flipped = d.flipped;
			firsts.forEach( function ( f ) {
				var n = f.el.getBoundingClientRect();
				var dx = f.r.left - n.left, dy = f.r.top - n.top;
				if ( ! dx && ! dy ) { return; }
				if ( flipped.indexOf( f.el ) === -1 ) { flipped.push( f.el ); }
				f.el.style.transition = 'none';
				f.el.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
				window.requestAnimationFrame( function () {
					f.el.style.transition = 'transform .16s ease';
					f.el.style.transform = '';
				} );
			} );
		},

		/** Section drop target: the top-level section the cursor is above (or end). */
		sectionDropAt: function ( y, excludeEl ) {
			var container = excludeEl.parentNode;
			var before = null, c = container.firstElementChild;
			while ( c ) {
				if ( c !== excludeEl && c.hasAttribute( 'data-fw-item-id' ) &&
					/section$/.test( ( this.index[ c.getAttribute( 'data-fw-item-id' ) ] || {} ).type || '' ) ) {
					var r = c.getBoundingClientRect();
					if ( y < r.top + r.height / 2 ) { before = c; break; }
				}
				c = c.nextElementSibling;
			}
			// Past the last section → keep it before the "+ Add Section" bar.
			if ( ! before && this.els.addZone && this.els.addZone.parentNode === container ) {
				before = this.els.addZone;
			}
			return { parent: container, before: before };
		},

		/** Id of the next sibling item of the given kind after `el` (or null). */
		nextItemId: function ( el, kind ) {
			var n = el.nextElementSibling;
			while ( n ) {
				if ( n.hasAttribute( 'data-fw-item-id' ) ) {
					var meta = this.index[ n.getAttribute( 'data-fw-item-id' ) ];
					if ( meta ) {
						var ok = kind === 'leaf' ? ! isContainerType( meta.type )
							: kind === 'column' ? meta.type === 'column'
							: /section$/.test( meta.type || '' );
						if ( ok ) { return n.getAttribute( 'data-fw-item-id' ); }
					}
				}
				n = n.nextElementSibling;
			}
			return null;
		},

		/* Leaf drag: target any column under the pointer; insert among its leaves. */
		computeLeafDrop: function ( x, y ) {
			var d = this.drag;
			var t = this.leafDropAt( x, y, d.el );
			if ( ! t ) { d.targetParentId = null; this.els.dropline.style.display = 'none'; return; }
			d.targetParentId = t.col.getAttribute( 'data-fw-item-id' );
			d.targetColEl    = t.col;
			d.leaves         = t.leaves;
			d.before         = t.before;
			this.showLeafDropline( t.col, t.before, t.leaves );
		},

		/** Resolve { col, before, leaves } for a point — shared by pointer-drag
		 *  reordering and native drag-to-add. Returns null if not over a column. */
		leafDropAt: function ( x, y, excludeEl ) {
			var under = document.elementFromPoint( x, y );
			var col = under ? this.nearestColumnEl( under ) : null;
			if ( ! col ) { return null; }
			var leaves = this.leafChildrenOf( col, excludeEl || null );
			var before = null;
			for ( var i = 0; i < leaves.length; i++ ) {
				var r = leaves[ i ].getBoundingClientRect();
				if ( y < r.top + r.height / 2 ) { before = leaves[ i ]; break; }
			}
			return { col: col, before: before, leaves: leaves };
		},

		showLeafDropline: function ( col, before, leaves ) {
			var line = this.els.dropline, cr = col.getBoundingClientRect();
			line.style.display = 'block';
			line.className = 'fw-le-dropline--h';
			line.style.left = cr.left + 'px';
			line.style.width = cr.width + 'px';
			line.style.height = '';
			line.style.top = ( before
				? before.getBoundingClientRect().top - 3
				: ( leaves.length ? leaves[ leaves.length - 1 ].getBoundingClientRect().bottom + 1 : cr.top + 6 )
			) + 'px';
		},

		/* Column drag: target any section under the pointer; insert among its
		 * columns (so a column can move within OR across sections). */
		computeColumnDrop: function ( x, y ) {
			var d = this.drag;
			var t = this.columnDropAt( x, y, d.el );
			if ( ! t ) { d.targetSectionId = null; this.els.dropline.style.display = 'none'; return; }
			d.targetSectionId = t.sectionEl.getAttribute( 'data-fw-item-id' );
			d.targetRowEl     = t.rowEl;
			d.before          = t.before;
			this.showColumnDropline( t.rowEl, t.before, d.el );
		},

		/** Resolve { sectionEl, rowEl, before } for a point — the section under the
		 *  pointer, the row to drop into, and the column to insert before (null =
		 *  append). Returns null if not over a section. */
		columnDropAt: function ( x, y, excludeEl ) {
			var under = document.elementFromPoint( x, y );
			if ( ! under ) { return null; }
			var sectionEl = this.nearestSectionEl( under );
			if ( ! sectionEl ) { return null; }

			var colUnder = this.nearestColumnEl( under );

			// NEST detection (one level deep): hovering the INTERIOR of another
			// depth-0 column → offer to drop the dragged column INSIDE it. The
			// outer left/right band stays a sibling-insert so you can still place
			// columns side-by-side. Disallowed when:
			//   - the target is the dragged column or a descendant of it
			//   - the target is itself already nested (one-level cap)
			//   - the dragged column already contains child columns (would make
			//     the target depth-2)
			if (
				colUnder
				&& colUnder !== excludeEl
				&& ! ( excludeEl && excludeEl.contains( colUnder ) )
				&& ! this.isColumnNested( colUnder )
				&& ! ( excludeEl && this.childColumnsOf( excludeEl ).length )
			) {
				var cr = colUnder.getBoundingClientRect();
				var band = Math.min( 44, cr.width * 0.25 );
				if ( x > cr.left + band && x < cr.right - band ) {
					return { nestColEl: colUnder, sectionEl: sectionEl };
				}
			}

			if ( colUnder && colUnder !== excludeEl ) {
				var r = colUnder.getBoundingClientRect();
				var before = ( x < r.left + r.width / 2 ) ? colUnder : this.nextColumnEl( colUnder, excludeEl );
				return { sectionEl: sectionEl, rowEl: colUnder.parentNode, before: before };
			}

			// Over the section but not a column → append into its last row.
			var rows = sectionEl.querySelectorAll( '.fw-row' );
			var rowEl = rows.length ? rows[ rows.length - 1 ] : ( sectionEl.querySelector( '.fw-container' ) || sectionEl );
			return { sectionEl: sectionEl, rowEl: rowEl, before: null };
		},

		/** Nearest section-like ancestor element of `el` (or null). */
		nearestSectionEl: function ( el ) {
			var node = el;
			while ( node && node !== document.body ) {
				if ( node.nodeType === 1 && node.hasAttribute && node.hasAttribute( 'data-fw-item-id' ) ) {
					var meta = this.index[ node.getAttribute( 'data-fw-item-id' ) ];
					if ( meta && /section$/.test( meta.type || '' ) ) { return node; }
				}
				node = node.parentNode;
			}
			return null;
		},

		/** Next column sibling after `colEl` (skipping the dragged element). */
		nextColumnEl: function ( colEl, excludeEl ) {
			var n = colEl.nextElementSibling;
			while ( n ) {
				if ( n !== excludeEl && n.hasAttribute( 'data-fw-item-id' ) &&
					( this.index[ n.getAttribute( 'data-fw-item-id' ) ] || {} ).type === 'column' ) { return n; }
				n = n.nextElementSibling;
			}
			return null;
		},

		showColumnDropline: function ( rowEl, before, excludeEl ) {
			var line = this.els.dropline, rr = rowEl.getBoundingClientRect();
			line.style.display = 'block';
			line.className = 'fw-le-dropline--v';
			line.style.width = '';
			line.style.top = rr.top + 'px';
			line.style.height = rr.height + 'px';

			var x;
			if ( before ) {
				x = before.getBoundingClientRect().left - 2;
			} else {
				var last = null, c = rowEl.firstElementChild;
				while ( c ) {
					if ( c !== excludeEl && c.hasAttribute( 'data-fw-item-id' ) &&
						( this.index[ c.getAttribute( 'data-fw-item-id' ) ] || {} ).type === 'column' ) { last = c; }
					c = c.nextElementSibling;
				}
				x = last ? last.getBoundingClientRect().right + 1 : rr.left + 4;
			}
			line.style.left = x + 'px';
		},

		/* ---- drag-to-add from the element panel (native DnD) ----------- */

		isElementDrag: function ( e ) {
			return !! ( e.dataTransfer &&
				Array.prototype.indexOf.call( e.dataTransfer.types || [], 'application/x-fw-element' ) !== -1 );
		},

		onAddDragEnter: function ( e ) {
			if ( ! this.isElementDrag( e ) ) { return; }
			e.preventDefault();
			if ( e.dataTransfer ) { e.dataTransfer.dropEffect = 'copy'; }
		},

		onAddDragOver: function ( e ) {
			if ( ! this.isElementDrag( e ) ) { return; }
			e.preventDefault();
			if ( e.dataTransfer ) { e.dataTransfer.dropEffect = 'copy'; }
			var t = this.leafDropAt( e.clientX, e.clientY, null );
			this.addDropTarget = t;
			if ( t ) { this.showLeafDropline( t.col, t.before, t.leaves ); }
			else { this.els.dropline.style.display = 'none'; }
		},

		onAddDrop: function ( e ) {
			if ( ! this.isElementDrag( e ) ) { return; }
			e.preventDefault();
			var tag = e.dataTransfer.getData( 'application/x-fw-element' ) || e.dataTransfer.getData( 'text/plain' );
			this.els.dropline.style.display = 'none';
			var t = this.addDropTarget;
			this.addDropTarget = null;
			if ( ! tag || ! t || ! t.col ) { return; }
			this.toShell( 'add-element', {
				tag:            tag,
				targetParentId: t.col.getAttribute( 'data-fw-item-id' ),
				beforeId:       t.before ? t.before.getAttribute( 'data-fw-item-id' ) : null
			} );
		},

		onAddDragLeave: function ( e ) {
			if ( e.relatedTarget === null ) { this.els.dropline.style.display = 'none'; }
		},

		/** Insert a newly-created element's HTML into the target column + select it. */
		insertElement: function ( payload ) {
			if ( ! payload || ! payload.targetParentId ) { return; }
			var col = document.querySelector( '[data-fw-item-id="' + payload.targetParentId + '"]' );
			if ( ! col ) { this.log( 'insert-element: target column not found' ); return; }

			var tmp = document.createElement( 'div' );
			tmp.innerHTML = String( payload.html || '' ).trim();
			var nu = tmp.firstElementChild;
			if ( ! nu ) { return; }

			var beforeEl = payload.beforeId ? document.querySelector( '[data-fw-item-id="' + payload.beforeId + '"]' ) : null;
			if ( beforeEl && beforeEl.parentNode ) {
				beforeEl.parentNode.insertBefore( nu, beforeEl );
			} else {
				var leaves = this.leafChildrenOf( col, null );
				var content = leaves.length ? leaves[ leaves.length - 1 ].parentNode : col;
				content.appendChild( nu );
			}
			this.ensureSelectable( nu );
			this.markEmptyColumns();
			this.select( nu, payload.id );
		},

		/** Insert a freshly-added section at the page root, then select it. The
		 *  shell already sent `sync-model` (so the new section + column ids are in
		 *  the index); here we only place the DOM. afterId is the previous last
		 *  top-level item — we drop after it; on an empty page we append to the
		 *  page-builder content container. */
		insertSection: function ( payload ) {
			if ( ! payload || ! payload.id || ! payload.html ) { return; }

			var tmp = document.createElement( 'div' );
			tmp.innerHTML = String( payload.html || '' ).trim();
			var nu = tmp.firstElementChild;
			if ( ! nu ) { return; }

			var placed = false;
			if ( payload.afterId ) {
				var after = document.querySelector( '[data-fw-item-id="' + payload.afterId + '"]' );
				if ( after && after.parentNode ) {
					after.parentNode.insertBefore( nu, after.nextSibling );
					placed = true;
				}
			}
			if ( ! placed ) {
				var container = this.findSectionsContainer();
				if ( container ) { container.appendChild( nu ); placed = true; }
			}
			if ( ! placed ) { return; }

			this.ensureSelectable( nu );
			this.markEmptyColumns( nu );
			this.ensureAddSectionZone();
			this.ensureSectionAddColZones();
			this.select( nu, payload.id );
			nu.scrollIntoView( { behavior: 'smooth', block: 'center' } );
		},

		/** Select an item by id; optionally scroll it into view (navigator jumps
		 *  scroll, breadcrumb crumbs don't — the ancestor is already on screen). */
		focusItem: function ( id, scroll ) {
			if ( ! id ) { return; }
			var el = document.querySelector( '[data-fw-item-id="' + id + '"]' );
			if ( ! el ) { return; }
			this.select( el, id );
			if ( scroll ) { el.scrollIntoView( { behavior: 'smooth', block: 'start' } ); }
		},

		/** Move a section element to sit before `beforeId` (or to the end, before the
		 *  add-section zone) — the DOM half of a navigator reorder. */
		/** Core FLIP: for each [el, oldRect] pair, animate from its old box to where it
		 *  sits now (call AFTER the DOM has moved). Gives the smooth slide-into-place. */
		_flipRun: function ( pairs ) {
			for ( var i = 0; i < pairs.length; i++ ) {
				var el = pairs[ i ][ 0 ], r = pairs[ i ][ 1 ], nr = el.getBoundingClientRect();
				var dx = r.left - nr.left, dy = r.top - nr.top;
				if ( ! dx && ! dy ) { continue; }
				el.style.transition = 'none';
				el.style.transform  = 'translate(' + dx + 'px,' + dy + 'px)';
				void el.offsetWidth;                 // commit the start position
				el.style.transition = 'transform .24s cubic-bezier( .2, .7, .3, 1 )';
				el.style.transform  = '';
				( function ( n ) {
					var clear = function () { n.style.transition = ''; n.style.transform = ''; n.removeEventListener( 'transitionend', clear ); };
					n.addEventListener( 'transitionend', clear );
				} )( el );
			}
		},

		/** FLIP a same-parent reorder: snapshot each child's box, run the move, animate. */
		flipSiblings: function ( parent, doMove ) {
			if ( ! parent ) { doMove(); return; }
			var kids = Array.prototype.slice.call( parent.children );
			var pairs = kids.map( function ( k ) { return [ k, k.getBoundingClientRect() ]; } );
			doMove();
			this._flipRun( pairs );
		},

		/** FLIP after a subtree re-render: match new stamped nodes to their pre-swap boxes. */
		flipFromRects: function ( root, pre ) {
			var nodes = root.querySelectorAll( '[data-fw-item-id]' ), pairs = [];
			for ( var i = 0; i < nodes.length; i++ ) {
				var r = pre[ nodes[ i ].getAttribute( 'data-fw-item-id' ) ];
				if ( r ) { pairs.push( [ nodes[ i ], r ] ); }
			}
			this._flipRun( pairs );
		},

		moveSection: function ( payload ) {
			if ( ! payload || ! payload.id ) { return; }
			var el = document.querySelector( '[data-fw-item-id="' + payload.id + '"]' );
			if ( ! el ) { return; }
			var ref = payload.beforeId ? document.querySelector( '[data-fw-item-id="' + payload.beforeId + '"]' ) : null;
			var self = this;
			var parent = ( ref && ref.parentNode ) ? ref.parentNode : this.findSectionsContainer();
			this.flipSiblings( parent, function () {
				if ( ref && ref.parentNode ) {
					ref.parentNode.insertBefore( el, ref );
				} else {
					var container = self.findSectionsContainer();
					if ( container ) {
						if ( self.els.addZone && self.els.addZone.parentNode === container ) {
							container.insertBefore( el, self.els.addZone );
						} else {
							container.appendChild( el );
						}
					}
				}
			} );
			this.ensureAddSectionZone();
			if ( this.activeId === payload.id ) { this.reposition(); }
		},

		/** Replace the entire builder content in the canvas with freshly-rendered
		 *  HTML (used by undo/redo). Removes the current top-level sections + the
		 *  editor's add-section zone, inserts the new sections in their place, and
		 *  re-runs the editor decorations. The shell sends `sync-model` first, so
		 *  the index already matches the new HTML's item ids. */
		renderPage: function ( payload ) {
			if ( ! payload || typeof payload.html !== 'string' ) { return; }
			var container = this.findSectionsContainer();
			if ( ! container ) { this.log( 'render-page: no container' ); return; }

			var tmp = document.createElement( 'div' );
			tmp.innerHTML = payload.html.trim();
			var newNodes = Array.prototype.slice.call( tmp.children );

			// Insertion anchor = whatever currently precedes the first section, so
			// new content lands in the same spot even if the container holds more
			// than just builder sections.
			var kids = Array.prototype.slice.call( container.children );
			var firstSection = null;
			for ( var i = 0; i < kids.length; i++ ) {
				if ( kids[ i ].hasAttribute && kids[ i ].hasAttribute( 'data-fw-item-id' ) ) { firstSection = kids[ i ]; break; }
			}
			var anchorPrev = firstSection ? firstSection.previousSibling : null;

			// Remove the old sections + the editor's add-section zone.
			kids.forEach( function ( c ) {
				if ( c.classList && c.classList.contains( 'fw-le-add-section-zone' ) ) { c.parentNode.removeChild( c ); return; }
				if ( c.hasAttribute && c.hasAttribute( 'data-fw-item-id' ) ) { c.parentNode.removeChild( c ); }
			} );

			this.els.addZone = null;
			this.clearSelection();
			this.hoverEl = null;
			if ( this.els.hoverBox ) { this.els.hoverBox.style.display = 'none'; }

			var ref = anchorPrev ? anchorPrev.nextSibling : container.firstChild;
			newNodes.forEach( function ( n ) { container.insertBefore( n, ref ); } );

			this.markEmptyColumns();
			this.ensureSectionAddColZones();
			this.ensureAddSectionZone();
			this.refreshHiddenMarks();
		},

		/** The element that holds top-level sections. Prefer the page-builder
		 *  content wrapper; else fall back to the parent of any indexed top-level
		 *  section already in the DOM. */
		findSectionsContainer: function () {
			var pbc = document.querySelector( '.fw-page-builder-content' );
			if ( pbc ) { return pbc; }
			var firstSection = document.querySelector( '[data-fw-item-id]' );
			if ( firstSection ) { return firstSection.parentNode; }
			// Blank builder page: fall back to the post content wrapper.
			var ec = document.querySelector( '.entry-content, .fw-page-content, article .entry-content, main' );
			return ec || document.body || null;
		},

		/** A persistent "+ Add Section" bar pinned after the last section (and an
		 *  "Add your first section" empty-state when the page has no sections).
		 *  Clicking it asks the shell to open the structure picker. Kept last in the
		 *  sections container and re-synced after every structural change. */
		ensureAddSectionZone: function () {
			var container = this.findSectionsContainer();
			if ( ! container ) { return; }

			var l = ( this.config && this.config.l10n ) || {};
			var zone = this.els.addZone;
			if ( ! zone ) {
				var self = this;
				zone = this.els.addZone = document.createElement( 'div' );
				zone.className = 'fw-le-add-section-zone';
				zone.innerHTML = '<button type="button" class="fw-le-add-section-btn">' +
					'<span class="fw-le-add-section-plus">+</span><em></em></button>';
				zone.querySelector( '.fw-le-add-section-btn' ).addEventListener( 'click', function ( e ) {
					e.preventDefault();
					e.stopPropagation();
					self.toShell( 'open-structure-picker', {} );
				} );
			}

			var empty = ! this.model || this.model.length === 0;
			zone.classList.toggle( 'fw-le-add-section-zone--empty', empty );
			zone.querySelector( 'em' ).textContent = empty
				? ( l.firstSection || 'Add your first section' )
				: ( l.addSectionHere || 'Add Section' );

			container.appendChild( zone ); // always keep it last
		},

		/** Inject a "+ Add Column" bar at the bottom of each section (below its
		 *  columns), re-created after every section re-render. Clicking it asks the
		 *  shell to open the column-width picker for that section. */
		ensureSectionAddColZones: function () {
			var self = this;
			var all = document.querySelectorAll( '[data-fw-item-id]' );
			for ( var i = 0; i < all.length; i++ ) {
				var el = all[ i ];
				var meta = this.index[ el.getAttribute( 'data-fw-item-id' ) ];
				if ( ! meta || ! /section$/.test( meta.type || '' ) ) { continue; }

				// Drop the zone into the COLUMN container (the shared parent of the
				// section's columns), not the <section> itself. Appending to the
				// section lands it in the theme's own section layout — which is often
				// a flex/grid row, floating the zone to one side. Inside the column
				// container it flows after the columns as a full-width bar.
				// When the section holds a Container element, the add-column zone must sit
				// AFTER the container band(s) — appending it into the first column's row would
				// drop it ABOVE the container. Place it at the section level instead.
				var hasContainer = false;
				var _descs = el.querySelectorAll( '[data-fw-item-id]' );
				for ( var _d = 0; _d < _descs.length; _d++ ) {
					var _dm = this.index[ _descs[ _d ].getAttribute( 'data-fw-item-id' ) ];
					if ( _dm && _dm.type === 'container' ) { hasContainer = true; break; }
				}
				var container = hasContainer ? el : ( this.columnContainerOf( el ) || el );
				if ( container.querySelector( ':scope > .fw-le-addcol-zone' ) ) { continue; }

				var sid  = el.getAttribute( 'data-fw-item-id' );
				var zone = document.createElement( 'div' );
				zone.className = 'fw-le-addcol-zone';
				zone.innerHTML = '<button type="button" class="fw-le-addcol-btn">' +
					'<span class="fw-le-addcol-plus">+</span> ' +
					( ( ( this.config && this.config.l10n ) || {} ).addColumn || 'Add Column' ) + '</button>';
				zone.querySelector( 'button' ).addEventListener( 'click', ( function ( sectionId ) {
					return function ( e ) {
						e.preventDefault();
						e.stopPropagation();
						self.toShell( 'open-column-picker', { id: sectionId } );
					};
				} )( sid ) );
				container.appendChild( zone );
			}
		},

		/** The element that holds a section's columns — the parent of its first
		 *  column descendant. Themes wrap columns in their own row/container (e.g.
		 *  `.container > .row`), so this finds wherever the columns actually live. */
		columnContainerOf: function ( sectionEl ) {
			var nodes = sectionEl.querySelectorAll( '[data-fw-item-id]' );
			for ( var i = 0; i < nodes.length; i++ ) {
				var m = this.index[ nodes[ i ].getAttribute( 'data-fw-item-id' ) ];
				if ( m && m.type === 'column' ) { return nodes[ i ].parentNode; }
			}
			return null;
		},

		/** Tag columns with no leaf children so CSS can render them as a visible,
		 *  labelled drop zone (an empty new section is otherwise an unusable sliver). */
		markEmptyColumns: function ( scope ) {
			var root = scope || document;
			var cols = root.querySelectorAll ? root.querySelectorAll( '[data-fw-item-id]' ) : [];
			for ( var i = 0; i < cols.length; i++ ) {
				var el = cols[ i ];
				var meta = this.index[ el.getAttribute( 'data-fw-item-id' ) ];
				if ( ! meta || ( meta.type !== 'column' && meta.type !== 'flexbox' ) ) { continue; }
				// A column / flexbox holding nested containers is NOT empty even with no leaves.
				var hasContent = this.leafChildrenOf( el, null ).length > 0 ||
					this.childColumnsOf( el ).length > 0 ||
					( el.querySelector && !! el.querySelector( '.fw-flexbox[data-fw-item-id]' ) );
				if ( ! hasContent ) { el.classList.add( 'fw-le-empty-col' ); }
				else { el.classList.remove( 'fw-le-empty-col' ); }
			}
		},

		/** Inline / empty elements (e.g. an icon with no glyph) can render to a
		 *  0×0 box that's impossible to hover or reselect. Force such collapsed
		 *  items to a clickable block so the editor can always reach them. */
		ensureSelectable: function ( el ) {
			if ( ! el || ! el.getBoundingClientRect ) { return; }
			var r = el.getBoundingClientRect();
			if ( r.height < 8 && r.width < 8 ) { el.classList.add( 'fw-le-collapsed' ); }
			else { el.classList.remove( 'fw-le-collapsed' ); }
		},

		nearestColumnEl: function ( el ) {
			var node = el;
			while ( node && node !== document.body ) {
				if ( node.nodeType === 1 && node.hasAttribute && node.hasAttribute( 'data-fw-item-id' ) ) {
					var meta = this.index[ node.getAttribute( 'data-fw-item-id' ) ];
					if ( meta && ( meta.type === 'column' || meta.type === 'flexbox' ) ) { return node; }
				}
				node = node.parentNode;
			}
			return null;
		},

		/** Is `colEl` itself nested inside another column? (walks ancestors,
		 *  NOT including colEl). Used to cap authoring at one level deep. */
		isColumnNested: function ( colEl ) {
			var node = colEl.parentNode;
			while ( node && node !== document.body ) {
				if ( node.nodeType === 1 && node.hasAttribute && node.hasAttribute( 'data-fw-item-id' ) ) {
					var meta = this.index[ node.getAttribute( 'data-fw-item-id' ) ];
					if ( meta && meta.type === 'column' ) { return true; }
				}
				node = node.parentNode;
			}
			return false;
		},

		/** Direct-ish child columns of `colEl` (any column whose nearest column
		 *  ancestor is colEl). */
		childColumnsOf: function ( colEl ) {
			var all = colEl.querySelectorAll( '[data-fw-item-id]' ), out = [];
			for ( var i = 0; i < all.length; i++ ) {
				var el = all[ i ];
				if ( el === colEl ) { continue; }
				var meta = this.index[ el.getAttribute( 'data-fw-item-id' ) ];
				if ( ! meta || meta.type !== 'column' ) { continue; }
				if ( this.nearestColumnEl( el.parentNode ) === colEl ) { out.push( el ); }
			}
			return out;
		},

		/** Highlight a column as the pending nest target (or clear all). */
		setNestTarget: function ( colEl ) {
			var prev = document.querySelectorAll( '.fw-le-nest-target' );
			for ( var i = 0; i < prev.length; i++ ) {
				if ( prev[ i ] !== colEl ) { prev[ i ].classList.remove( 'fw-le-nest-target' ); }
			}
			if ( colEl ) { colEl.classList.add( 'fw-le-nest-target' ); }
		},

		/** Leaf elements whose nearest column ancestor is `colEl` (excludes one). */
		leafChildrenOf: function ( colEl, excludeEl ) {
			var all = colEl.querySelectorAll( '[data-fw-item-id]' ), out = [];
			for ( var i = 0; i < all.length; i++ ) {
				var el = all[ i ];
				if ( el === excludeEl ) { continue; }
				var meta = this.index[ el.getAttribute( 'data-fw-item-id' ) ];
				if ( ! meta || isContainerType( meta.type ) ) { continue; }
				if ( this.nearestColumnEl( el ) === colEl ) { out.push( el ); }
			}
			return out;
		},

		computeDropTarget: function ( x, y ) {
			var d = this.drag;
			var pos = d.horizontal ? x : y;
			for ( var i = 0; i < d.siblings.length; i++ ) {
				var s = d.siblings[ i ];
				if ( s === d.el ) { continue; }
				var r = s.getBoundingClientRect();
				var mid = d.horizontal ? ( r.left + r.width / 2 ) : ( r.top + r.height / 2 );
				if ( pos < mid ) { return s; }
			}
			return null; // past the last sibling → append
		},

		positionDropline: function ( before ) {
			var d = this.drag, line = this.els.dropline;
			var cr = d.container.getBoundingClientRect();
			line.style.display = 'block';
			line.className = d.horizontal ? 'fw-le-dropline--v' : 'fw-le-dropline--h';

			// Reference rect: the gap before `before`, or after the last non-dragged sibling.
			var refRect, atEnd = false;
			if ( before ) {
				refRect = before.getBoundingClientRect();
			} else {
				var last = null;
				for ( var i = d.siblings.length - 1; i >= 0; i-- ) {
					if ( d.siblings[ i ] !== d.el ) { last = d.siblings[ i ]; break; }
				}
				refRect = last ? last.getBoundingClientRect() : cr;
				atEnd = true;
			}

			if ( d.horizontal ) {
				line.style.top = cr.top + 'px';
				line.style.height = cr.height + 'px';
				line.style.width = '';
				line.style.left = ( atEnd ? refRect.right + 1 : refRect.left - 3 ) + 'px';
			} else {
				line.style.left = cr.left + 'px';
				line.style.width = cr.width + 'px';
				line.style.height = '';
				line.style.top = ( atEnd ? refRect.bottom + 1 : refRect.top - 3 ) + 'px';
			}
		},

		onDragUp: function () {
			var d = this.drag;
			if ( ! d ) { return; }
			window.removeEventListener( 'pointermove', d.move, true );
			window.removeEventListener( 'pointerup', d.up, true );
			window.removeEventListener( 'pointercancel', d.up, true );
			this.drag = null;

			this.els.dropline.style.display = 'none';
			this.setNestTarget( null );
			document.documentElement.classList.remove( 'fw-le-drag-active' );

			if ( ! d.started ) { return; } // it was a click, not a drag

			// Tear down the clone, un-placeholder the element, clear FLIP transforms.
			if ( d.clone && d.clone.parentNode ) { d.clone.parentNode.removeChild( d.clone ); }
			d.el.classList.remove( 'fw-le-dragging', 'fw-le-drag-placeholder' );
			d.el.style.height = '';
			if ( d.flipped ) {
				d.flipped.forEach( function ( el ) { el.style.transition = ''; el.style.transform = ''; } );
			}

			// The placeholder (d.el) is already in its final slot — commit it. Read
			// the new container + the next same-kind sibling straight from the DOM.
			var targetParentId, beforeId, kind;
			if ( d.isLeaf ) {
				kind = 'leaf';
				var col = this.nearestColumnEl( d.el );
				targetParentId = col ? col.getAttribute( 'data-fw-item-id' ) : null;
			} else if ( d.isColumn ) {
				kind = 'column';
				if ( d.nestColEl ) {
					// Nesting a column INTO another column. Target parent = that
					// column; the inner row is synthesized server-side, so the shell
					// re-renders the canvas after the model move (see move-item
					// handler). beforeId stays null (append into the parent column).
					targetParentId = d.nestColEl.getAttribute( 'data-fw-item-id' );
				} else {
					var sec = this.nearestSectionEl( d.el );
					targetParentId = sec ? sec.getAttribute( 'data-fw-item-id' ) : null;
				}
			} else {
				kind = 'section';
				targetParentId = null; // sections are top-level
			}

			if ( ( d.isLeaf || d.isColumn ) && ! targetParentId ) {
				this.select( d.el, d.id ); // dropped nowhere valid — leave as-is
				return;
			}
			// When nesting, beforeId is meaningless (the inner row doesn't exist in
			// the current DOM yet) — append into the parent column.
			beforeId = d.nestColEl ? null : this.nextItemId( d.el, kind );

			this.markEmptyColumns();
			this.ensureSectionAddColZones();
			this.ensureAddSectionZone();
			this.select( d.el, d.id );

			if ( window.fwNestedColDebug !== false && window.console ) {
				console.debug( '[nested-col][live] move-item id=' + d.id +
					' targetParent=' + targetParentId + ' beforeId=' + beforeId +
					' nested=' + ( !! d.nestColEl ) );
			}

			this.toShell( 'move-item', {
				id: d.id,
				targetParentId: targetParentId,
				beforeId: beforeId,
				nested: !! d.nestColEl
			} );
		},

		/** Swap a re-rendered item's HTML into the canvas, keeping it selected. */
		replaceItem: function ( payload ) {
			if ( ! payload || ! payload.id ) { return; }
			// Inject any design-skin stylesheets the re-rendered item needs, so a Design
			// change applies immediately (no full frame reload). Deduped by absolute href.
			if ( payload.styles && payload.styles.length ) {
				var _have = {}, _links = document.getElementsByTagName( 'link' ), _k;
				for ( _k = 0; _k < _links.length; _k++ ) { if ( _links[ _k ].href ) { _have[ _links[ _k ].href ] = 1; } }
				for ( _k = 0; _k < payload.styles.length; _k++ ) {
					var _href = payload.styles[ _k ];
					if ( _href && ! _have[ _href ] ) {
						var _lnk = document.createElement( 'link' );
						_lnk.rel = 'stylesheet'; _lnk.href = _href;
						( document.head || document.documentElement ).appendChild( _lnk );
						_have[ _href ] = 1;
					}
				}
			}
			var old = document.querySelector( '[data-fw-item-id="' + payload.id + '"]' );
			if ( ! old ) { this.log( 'replace: element not found', payload.id ); return; }

			var tmp = document.createElement( 'div' );
			tmp.innerHTML = String( payload.html || '' ).trim();
			var nu = tmp.firstElementChild;
			if ( ! nu ) { this.log( 'replace: empty html' ); return; }

			// FLIP: remember where every stamped descendant sits, to slide them from their
			// old spot to the new one after the swap (smooth navigator reorder).
			var _pre = null;
			if ( payload.animate ) {
				_pre = {};
				var _olds = old.querySelectorAll( '[data-fw-item-id]' );
				for ( var _i = 0; _i < _olds.length; _i++ ) {
					_pre[ _olds[ _i ].getAttribute( 'data-fw-item-id' ) ] = _olds[ _i ].getBoundingClientRect();
				}
			}

			old.parentNode.replaceChild( nu, old );
			if ( _pre ) { this.flipFromRects( nu, _pre ); }
			this.ensureSelectable( nu );
			this.markEmptyColumns();
			this.ensureSectionAddColZones();
			this.applyHiddenMark( payload.id );

			if ( this.hoverEl === old ) { this.hoverEl = null; }

			// A caller can ask to select a specific descendant after the swap (e.g.
			// the freshly-added column), so the user is taken straight to it instead
			// of the re-rendered container.
			if ( payload.selectId ) {
				var target = document.querySelector( '[data-fw-item-id="' + payload.selectId + '"]' );
				if ( target ) {
					this.select( target, payload.selectId );
					if ( ! payload.animate ) { target.scrollIntoView( { behavior: 'smooth', block: 'center' } ); }
					return;
				}
			}

			if ( this.activeEl === old || this.activeId === payload.id ) {
				this.select( nu, payload.id );
			} else {
				this.reposition();
			}
		},

		/* ---- model index ------------------------------------------------ */

		/** Wireframe / structural x-ray: outline every stamped item, colour-coded by
		 *  kind (section / column / element) so the whole page structure is visible at
		 *  once. Toggled from the shell (command palette). */
		applyWireframe: function ( on ) {
			document.body.classList.toggle( 'fw-le-wireframe', !! on );
			if ( ! on ) { return; }
			var self = this;
			Object.keys( this.index || {} ).forEach( function ( id ) {
				var el = document.querySelector( '[data-fw-item-id="' + id + '"]' );
				if ( ! el ) { return; }
				var t = ( self.index[ id ] && self.index[ id ].type ) || '';
				var kind = ( t === 'section' || /section$/.test( t ) ) ? 'section'
					: ( t === 'column' || t === 'flexbox' || t === 'row' || t === 'container' ) ? 'col'
					: 'el';
				el.setAttribute( 'data-fw-le-wf', kind );
			} );
		},

		/** WCAG contrast of a stamped element's text vs its effective background
		 *  (walks ancestors for the first opaque background). Replies to the shell. */
		computeContrast: function ( id ) {
			var el = id && document.querySelector( '[data-fw-item-id="' + id + '"]' );
			if ( ! el ) { this.toShell( 'contrast-result', { error: 1 } ); return; }
			function parse( c ) {
				var m = ( c || '' ).match( /rgba?\(([^)]+)\)/ );
				if ( ! m ) { return null; }
				var p = m[ 1 ].split( ',' ).map( function ( x ) { return parseFloat( x ); } );
				return { r: p[ 0 ], g: p[ 1 ], b: p[ 2 ], a: p.length > 3 ? p[ 3 ] : 1 };
			}
			function lum( c ) {
				var a = [ c.r, c.g, c.b ].map( function ( v ) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow( ( v + 0.055 ) / 1.055, 2.4 ); } );
				return 0.2126 * a[ 0 ] + 0.7152 * a[ 1 ] + 0.0722 * a[ 2 ];
			}
			var fg = parse( getComputedStyle( el ).color ) || { r: 0, g: 0, b: 0, a: 1 };
			var bg = null, node = el;
			while ( node && node.nodeType === 1 ) {
				var b = parse( getComputedStyle( node ).backgroundColor );
				if ( b && b.a > 0 ) { bg = b; break; }
				node = node.parentElement;
			}
			if ( ! bg ) { bg = { r: 255, g: 255, b: 255, a: 1 }; }
			var l1 = lum( fg ), l2 = lum( bg );
			var ratio = ( Math.max( l1, l2 ) + 0.05 ) / ( Math.min( l1, l2 ) + 0.05 );
			function s( c ) { return 'rgb(' + Math.round( c.r ) + ',' + Math.round( c.g ) + ',' + Math.round( c.b ) + ')'; }
			this.toShell( 'contrast-result', { ratio: Math.round( ratio * 100 ) / 100, aa: ratio >= 4.5, aaLarge: ratio >= 3, fg: s( fg ), bg: s( bg ) } );
		},

		buildIndex: function ( items, parentId ) {
			if ( ! items || ! items.length ) { return; }
			for ( var i = 0; i < items.length; i++ ) {
				var it = items[ i ];
				if ( ! it || typeof it !== 'object' ) { continue; }
				var id = ( it.atts && it.atts.unique_id ) || it.unique_id;
				if ( id ) {
					this.index[ id ] = {
						type:      it.type,
						shortcode: it.shortcode,
						label:     labelFor( it ),
						parentId:  parentId,
						note:      !! ( it.atts && it.atts._le_note ),
						locked:    !! ( it.atts && it.atts._le_locked ),
						// Per-device "Hide on" map ({ 'hide-md': true, … }) — drives
						// the eye state + canvas dimming for the previewed device.
						responsiveHide: ( it.atts && it.atts.responsive_hide && typeof it.atts.responsive_hide === 'object' )
							? it.atts.responsive_hide : null
					};
				}
				if ( it._items && it._items.length ) {
					this.buildIndex( it._items, id || parentId );
				}
			}
		},

		/* ---- overlay ---------------------------------------------------- */

		buildOverlay: function () {
			if ( this.els.root ) { return; }

			var SVG = {
				drag:  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="6" cy="3.5" r="1.1" fill="currentColor"/><circle cx="10" cy="3.5" r="1.1" fill="currentColor"/><circle cx="6" cy="8" r="1.1" fill="currentColor"/><circle cx="10" cy="8" r="1.1" fill="currentColor"/><circle cx="6" cy="12.5" r="1.1" fill="currentColor"/><circle cx="10" cy="12.5" r="1.1" fill="currentColor"/></svg>',
				up:    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
				copy:  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
				edit:  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M10.5 3l2.5 2.5-7 7-3 .5.5-3z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
				trash: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8h4.8l.6-8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
				addcol: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="2.5" y="3.5" width="4.5" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M11 5.5v5M8.5 8h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
				tpl:   '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2.5 6h11M6 6v7.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
				eye:   '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
				eyeOff: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5c1.2 0 2.3.4 3.2 1M14.5 8S12 12.5 8 12.5c-1.2 0-2.3-.4-3.2-1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2.5 2.5l11 11" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
				clip:  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="4" y="3" width="8" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="6" y="1.6" width="4" height="2.6" rx="0.6" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
				paste: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.5" y="3" width="9" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="5.5" y="1.6" width="5" height="2.6" rx="0.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 8h4M6 10.5h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
				menu:  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="8" cy="3" r="1.4" fill="currentColor"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/><circle cx="8" cy="13" r="1.4" fill="currentColor"/></svg>',
				ai:    '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M8 .6c.55 4.75 2.7 6.9 7.4 7.4-4.7.5-6.85 2.65-7.4 7.4-.55-4.75-2.7-6.9-7.4-7.4C5.3 7.5 7.45 5.35 8 .6z" fill="currentColor"/><path d="M13.7 1.1c.12 1.02.53 1.43 1.55 1.55-1.02.12-1.43.53-1.55 1.55-.12-1.02-.53-1.43-1.55-1.55 1.02-.12 1.43-.53 1.55-1.55z" fill="currentColor" opacity=".85"/></svg>'
			};

			var root = document.createElement( 'div' );
			root.id = 'fw-le-overlay';
			root.setAttribute( 'aria-hidden', 'true' );
			root.innerHTML =
				'<div class="fw-le-box fw-le-box--hover"></div>' +
				'<div class="fw-le-box fw-le-box--active">' +
					'<div class="fw-le-tag">' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-drag" title="Drag to reorder">' + SVG.drag + '</button>' +
						'<span class="fw-le-tag__label"></span>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-parent" title="Select parent">' + SVG.up + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-addcol" title="Add column" style="display:none">' + SVG.addcol + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-duplicate" title="Duplicate">' + SVG.copy + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-edit" title="Edit">' + SVG.edit + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-ai" title="Ask AI about this" style="display:none">' + SVG.ai + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-act-menu" title="More (right-click)">' + SVG.menu + '</button>' +
						'<button type="button" class="fw-le-tag__btn fw-le-tag__btn--danger fw-le-act-delete" title="Delete">' + SVG.trash + '</button>' +
					'</div>' +
				'</div>' +
				'<div class="fw-le-resize" style="display:none" title="Drag to resize (12-column grid)"></div>' +
				'<div class="fw-le-resize-tip" style="display:none"></div>' +
				'<div id="fw-le-dropline" style="display:none"></div>';

			document.body.appendChild( root );

			this.els.root      = root;
			this.els.hoverBox  = root.querySelector( '.fw-le-box--hover' );
			this.els.activeBox = root.querySelector( '.fw-le-box--active' );
			this.els.activeLbl = root.querySelector( '.fw-le-tag__label' );
			this.els.addColBtn = root.querySelector( '.fw-le-act-addcol' );
			this.els.aiBtn     = root.querySelector( '.fw-le-act-ai' );
			this.els.resize    = root.querySelector( '.fw-le-resize' );
			this.els.resizeTip = root.querySelector( '.fw-le-resize-tip' );
			this.els.dropline  = root.querySelector( '#fw-le-dropline' );

			var self = this;
			this.els.resize.addEventListener( 'pointerdown', function ( e ) {
				if ( self.isFreePlaced( self.activeEl ) ) { e.stopPropagation(); self.startFreeDrag( e, self.activeEl, 'resize' ); return; }
				self.startColResize( e );
			} );
			function on( sel, fn ) {
				root.querySelector( sel ).addEventListener( 'click', function ( e ) {
					e.preventDefault(); e.stopPropagation();
					fn();
				} );
			}
			// Drag handle starts a pointer drag (not a click).
			root.querySelector( '.fw-le-act-drag' ).addEventListener( 'pointerdown', function ( e ) {
				self.startDrag( e );
			} );
			on( '.fw-le-act-parent', function () { self.selectParent(); } );
			on( '.fw-le-act-addcol', function () {
				if ( self.activeId ) { self.toShell( 'add-column', { id: self.activeId } ); }
			} );
			on( '.fw-le-act-menu', function () {
				if ( ! self.activeId ) { return; }
				var r = root.querySelector( '.fw-le-act-menu' ).getBoundingClientRect();
				self.openContextMenu( self.activeId, r.left, r.bottom + 2 );
			} );
			on( '.fw-le-act-duplicate', function () {
				if ( self.activeId ) { self.toShell( 'duplicate-request', { id: self.activeId } ); }
			} );
			on( '.fw-le-act-edit', function () {
				if ( self.activeId ) { self.toShell( 'edit-request', { id: self.activeId } ); }
			} );
			on( '.fw-le-act-ai', function () {
				if ( self.activeId ) { self.toShell( 'ask-ai', { id: self.activeId } ); }
			} );
			on( '.fw-le-act-delete', function () {
				if ( ! self.activeId ) { return; }
				var label = ( self.index[ self.activeId ] && self.index[ self.activeId ].label ) || 'item';
				// Confirmation is shown by the shell (styled dialog), not a native prompt.
				self.toShell( 'delete-request', { id: self.activeId, label: label } );
			} );
		},

		/* ---- header / footer chrome tags ------------------------------- *
		 * The theme's rendered header + footer are already in this frame's DOM,
		 * but they are NOT page-builder items (no editable model here). Rather
		 * than fake inline editing, pin a small "Edit Header / Edit Footer" badge
		 * to each region that opens the right place in a NEW browser tab — the
		 * Theme Settings Header/Footer tab, or, when a Theme Builder part renders
		 * the region, that part's builder. Both URLs are resolved server-side and
		 * arrive in `config.chrome` ({ header:{url,label,title}, footer:{...} }). */
		setupChromeTags: function () {
			var chrome = this.config.chrome;
			if ( ! chrome ) { return; }
			var self = this;
			[ 'header', 'footer' ].forEach( function ( kind ) {
				var spec = chrome[ kind ];
				if ( ! spec || ! spec.url ) { return; }
				var region = self.findChromeRegion( kind );
				if ( ! region ) { return; }
				self.attachChromeTag( region, kind, spec );
			} );
		},

		/** The outermost <header>/<footer> region of the theme chrome — skipping any
		 *  that sits inside a builder item (a section's own <header>, etc.). */
		findChromeRegion: function ( kind ) {
			var sels = kind === 'header'
				? [ 'header.fw-tb-header', '#masthead', 'header[role="banner"]', 'body > header', '.site-header', 'header' ]
				: [ 'footer.fw-tb-footer', '#colophon', 'footer[role="contentinfo"]', 'body > footer', '.site-footer', 'footer' ];
			for ( var i = 0; i < sels.length; i++ ) {
				var els = document.querySelectorAll( sels[ i ] );
				for ( var j = 0; j < els.length; j++ ) {
					var el = els[ j ];
					// Not a chrome region if it lives inside the page's builder content.
					if ( el.closest( '[data-fw-item-id]' ) ) { continue; }
					// Nor if it is (or is inside) the editor's own injected chrome.
					if ( el.closest( '#fw-le-overlay, .fw-le-add-section-zone, .fw-le-addcol-zone' ) ) { continue; }
					return el;
				}
			}
			return null;
		},

		/** Pin the badge to a region. Gives the region a positioning context only
		 *  when it is statically positioned (relative-with-no-offset never shifts
		 *  layout, and a sticky/relative/absolute header already is a context). */
		attachChromeTag: function ( region, kind, spec ) {
			if ( region.querySelector( ':scope > .fw-le-chrome-tag' ) ) { return; }
			try {
				if ( window.getComputedStyle( region ).position === 'static' ) {
					region.style.position = 'relative';
				}
			} catch ( e ) {}
			region.classList.add( 'fw-le-chrome-region' );

			var GEAR = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 5.4A2.6 2.6 0 1 0 8 10.6 2.6 2.6 0 0 0 8 5.4zm5.6 2.6c0 .3 0 .6-.1.9l1.3 1-.9 1.6-1.6-.5c-.4.4-.9.6-1.4.8L10.6 15H8.8l-.3-1.7c-.5-.2-1-.4-1.4-.8l-1.6.5-.9-1.6 1.3-1c0-.3-.1-.6-.1-.9s0-.6.1-.9l-1.3-1 .9-1.6 1.6.5c.4-.4.9-.6 1.4-.8L8.8 1h1.8l.3 1.7c.5.2 1 .4 1.4.8l1.6-.5.9 1.6-1.3 1c.1.3.1.6.1.9z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';
			var tag = document.createElement( 'button' );
			tag.type = 'button';
			tag.className = 'fw-le-chrome-tag fw-le-chrome-tag--' + kind;
			tag.setAttribute( 'title', spec.title || ( 'Edit ' + kind + ' in a new tab' ) );
			tag.innerHTML = '<span class="fw-le-chrome-tag__ic">' + GEAR + '</span>' +
				'<span class="fw-le-chrome-tag__lbl"></span>';
			tag.querySelector( '.fw-le-chrome-tag__lbl' ).textContent = spec.label || ( 'Edit ' + kind );

			tag.addEventListener( 'click', function ( e ) {
				e.preventDefault();
				e.stopPropagation();
				window.open( spec.url, '_blank', 'noopener' );
			} );
			// Don't let a hover over the badge try to select the region beneath it.
			tag.addEventListener( 'mouseover', function ( e ) { e.stopPropagation(); }, true );

			region.appendChild( tag );
		},

		bindEvents: function () {
			var self = this;

			document.addEventListener( 'mouseover', function ( e ) {
				if ( self.editing ) { return; }
				var hit = self.selectableFrom( e.target );
				self.setHover( hit ? hit.el : null );
			}, false );

			// Freeform (7h): press and drag an item of a Freeform Div to place it.
			document.addEventListener( 'pointerdown', function ( e ) {
				if ( self.editing || e.button !== 0 || self.animating ) { return; }
				if ( e.target.closest && e.target.closest( '#fw-le-overlay, .fw-le-ctxmenu' ) ) { return; }
				var fel = self.freeItemFrom( e.target );
				if ( fel ) { self.startFreeDrag( e, fel, 'move' ); }
			}, { capture: true, passive: false } );
			document.addEventListener( 'dragstart', function ( e ) {
				if ( e.target && e.target.closest && e.target.closest( '.fw-free' ) ) { e.preventDefault(); }
			}, true );

			document.addEventListener( 'click', function ( e ) {
				if ( self._freeNoClick ) { self._freeNoClick = false; e.preventDefault(); e.stopPropagation(); return; }
				if ( self.editing ) { return; } // let clicks place the caret while editing
				if ( e.target.closest && e.target.closest( '#fw-le-overlay' ) ) { return; }
				// Editor chrome injected into the canvas (add-section / add-column
				// bars) handles its own clicks — don't hijack them for selection.
				if ( e.target.closest && e.target.closest( '.fw-le-addcol-zone, .fw-le-add-section-zone' ) ) { return; }
				// The header/footer "Edit …" badge handles its own click (opens a new tab).
				if ( e.target.closest && e.target.closest( '.fw-le-chrome-tag' ) ) { return; }
				var hit = self.selectableFrom( e.target );
				if ( hit ) {
					e.preventDefault();
					e.stopPropagation();
					self.select( hit.el, hit.id );
				}
			}, { capture: true, passive: false } );

			// Global editor shortcuts fired while focus is INSIDE this iframe never
			// reach the shell's own document listener, so the browser runs its
			// default (Ctrl+K → address-bar search). Catch them here and forward them
			// to the shell. Ctrl/Cmd+K and Ctrl/Cmd+S work even during inline editing;
			// undo/redo and "?" only outside a text field so native editing is intact.
			document.addEventListener( 'keydown', function ( e ) {
				var t = e.target, tag = t && t.tagName;
				var inField = ( tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ( t && t.isContentEditable ) );
				var mod = e.ctrlKey || e.metaKey;
				var k = ( e.key || '' ).toLowerCase();
				if ( mod && k === 'k' ) { e.preventDefault(); self.toShell( 'shortcut', { key: 'k' } ); }
				else if ( mod && k === 's' ) { e.preventDefault(); self.toShell( 'shortcut', { key: 's' } ); }
				else if ( ! inField && ! mod && ! e.altKey && /^Arrow(Up|Down|Left|Right)$/.test( e.key ) && self.isFreePlaced( self.activeEl ) ) {
					e.preventDefault();
					self.nudgeFree( e.key, e.shiftKey ? 10 : 1 );
				}
				else if ( ! inField ) {
					if ( mod && k === 'z' ) { e.preventDefault(); self.toShell( 'shortcut', { key: 'z', shift: !! e.shiftKey } ); }
					else if ( mod && k === 'y' ) { e.preventDefault(); self.toShell( 'shortcut', { key: 'y' } ); }
					else if ( ! mod && e.key === '?' ) { e.preventDefault(); self.toShell( 'shortcut', { key: '?' } ); }
					else if ( e.altKey && ( e.key === 'ArrowUp' || e.key === 'ArrowDown' ) ) { e.preventDefault(); self.toShell( 'shortcut', { key: e.key === 'ArrowUp' ? 'nudge-up' : 'nudge-down' } ); }
					// Animate: K adds a keyframe, Space plays (the shell's Animate workspace handles them).
					else if ( self.animating && ! mod && ! e.altKey && ( k === 'k' || e.key === ' ' ) ) { e.preventDefault(); self.toShell( 'shortcut', { key: k === 'k' ? 'anim-key' : 'anim-play' } ); }
				}
			}, false );

			// Double-click a text block to edit it inline (cursor at the click point).
			document.addEventListener( 'dblclick', function ( e ) { self.onDblClick( e ); }, false );

			// Right-click an item → select it + open the full action menu at the cursor.
			// Use the DOM0 `oncontextmenu` property (returning false) rather than
			// addEventListener: returning false cancels the native menu reliably even
			// when a host plugin has forced all addEventListener listeners passive
			// (which would make e.preventDefault() a no-op and leave the native menu
			// showing on top). Outside an item we return true so the native menu works.
			document.oncontextmenu = function ( e ) {
				e = e || window.event;
				if ( self.editing ) { return true; }
				var hit = self.selectableFrom( e.target );
				if ( ! hit ) { return true; }
				self.select( hit.el, hit.id );
				if ( ! self.animating ) { self.openContextMenu( hit.id, e.clientX, e.clientY ); }
				if ( e.preventDefault ) { e.preventDefault(); }
				return false;
			};

			var reflow = function () {
				if ( self.rafPending ) { return; }
				self.rafPending = true;
				window.requestAnimationFrame( function () {
					self.rafPending = false;
					self.reposition();
				} );
			};
			window.addEventListener( 'scroll', reflow, true );
			window.addEventListener( 'resize', reflow, false );

			// Relay undo/redo keys to the shell — but not while inline-editing text,
			// where Ctrl+Z should do the browser's native text undo.
			document.addEventListener( 'keydown', function ( e ) {
				if ( self.editing ) { return; } // inline text editing keeps native keys
				var key = e.key || '';
				var t = e.target, tag = t && t.tagName;
				var inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ( t && t.isContentEditable );

				// Esc — close the action menu, else deselect.
				if ( key === 'Escape' ) {
					if ( self.els.ctxmenu ) { self.closeContextMenu(); }
					else if ( self.activeId ) { self.clearSelection(); }
					return;
				}
				// Delete / Backspace — remove the selected item (not while in a field).
				if ( ( key === 'Delete' || key === 'Backspace' ) && self.activeId && ! inField && ! self.animating ) {
					e.preventDefault();
					var label = ( self.index[ self.activeId ] && self.index[ self.activeId ].label ) || 'item';
					self.toShell( 'delete-request', { id: self.activeId, label: label } );
					return;
				}

				if ( ! ( e.ctrlKey || e.metaKey ) ) { return; }
				var k = key.toLowerCase();
				if ( k === 's' ) { e.preventDefault(); self.toShell( 'save-request', {} ); }
				else if ( k === 'z' && ! e.shiftKey ) { e.preventDefault(); self.toShell( 'undo', {} ); }
				else if ( k === 'y' || ( k === 'z' && e.shiftKey ) ) { e.preventDefault(); self.toShell( 'redo', {} ); }
				// Copy the selected item — but don't hijack a real text selection.
				else if ( k === 'c' && self.activeId && ! ( window.getSelection && String( window.getSelection() ) ) ) {
					e.preventDefault(); self.toShell( 'copy-request', { id: self.activeId } );
				}
				else if ( k === 'v' ) { e.preventDefault(); self.toShell( 'paste-request', { id: self.activeId || null } ); }
				else if ( k === 'd' && self.activeId ) { e.preventDefault(); self.toShell( 'duplicate-request', { id: self.activeId } ); }
			}, false );
			// Drag-to-add uses the shell's pointer-capture relay (add-dragover /
			// add-drop messages → pointerAddOver / pointerAddDrop), not native DnD,
			// since native HTML5 DnD can't reliably cross the same-origin iframe.
		},

		selectableFrom: function ( el ) {
			var node = el;
			while ( node && node !== document.body ) {
				if ( node.nodeType === 1 && node.hasAttribute && node.hasAttribute( 'data-fw-item-id' ) ) {
					var id = node.getAttribute( 'data-fw-item-id' );
					if ( this.index[ id ] && ! this.index[ id ].locked ) { return { el: node, id: id }; }
				}
				node = node.parentNode;
			}
			return null;
		},

		/* ---- selection / hover ----------------------------------------- */

		/** Highlight an element because the Structure tree row is hovered (shell-driven).
		 *  Deliberately does NOT call toShell, so it can't feed back into the tree. */
		hoverFromShell: function ( id ) {
			var el = id ? document.querySelector( '[data-fw-item-id="' + id + '"]' ) : null;
			if ( ! el || el === this.activeEl ) { this.els.hoverBox.style.display = 'none'; return; }
			this.hoverEl = el;
			this.placeBox( this.els.hoverBox, el );
		},

		setHover: function ( el ) {
			this.hoverEl = el;
			this.toShell( 'hover-item', { id: el ? el.getAttribute( 'data-fw-item-id' ) : null } );
			if ( this.boxModelOn ) { if ( el ) { this.showBoxModelFor( el ); } else { this.hideBoxModel(); } }
			if ( ! el || el === this.activeEl ) {
				this.els.hoverBox.style.display = 'none';
				return;
			}
			this.placeBox( this.els.hoverBox, el );
		},

		/* ---- box-model visualiser (margin / padding overlay) ----------- */
		applyBoxModel: function ( on ) {
			this.boxModelOn = !! on;
			if ( ! on ) { this.hideBoxModel(); }
		},
		hideBoxModel: function () { if ( this.els.boxModel ) { this.els.boxModel.style.display = 'none'; } },
		showBoxModelFor: function ( el ) {
			var d = this.els.boxModel;
			if ( ! d ) {
				d = this.els.boxModel = document.createElement( 'div' );
				d.id = 'fw-le-boxmodel'; d.setAttribute( 'aria-hidden', 'true' );
				d.innerHTML =
					'<i class="fw-le-bm-m fw-le-bm-mt"></i><i class="fw-le-bm-m fw-le-bm-mr"></i><i class="fw-le-bm-m fw-le-bm-mb"></i><i class="fw-le-bm-m fw-le-bm-ml"></i>' +
					'<i class="fw-le-bm-p fw-le-bm-pt"></i><i class="fw-le-bm-p fw-le-bm-pr"></i><i class="fw-le-bm-p fw-le-bm-pb"></i><i class="fw-le-bm-p fw-le-bm-pl"></i>' +
					'<i class="fw-le-bm-label"></i>';
				document.body.appendChild( d );
			}
			d.style.display = 'block';
			var r = el.getBoundingClientRect(), cs = getComputedStyle( el );
			function n( v ) { return parseFloat( v ) || 0; }
			var mt = n( cs.marginTop ), mr = n( cs.marginRight ), mb = n( cs.marginBottom ), ml = n( cs.marginLeft );
			var pt = n( cs.paddingTop ), pr = n( cs.paddingRight ), pb = n( cs.paddingBottom ), pl = n( cs.paddingLeft );
			function set( sel, x, y, w, h ) {
				var e = d.querySelector( sel );
				e.style.left = x + 'px'; e.style.top = y + 'px';
				e.style.width = Math.max( 0, w ) + 'px'; e.style.height = Math.max( 0, h ) + 'px';
			}
			set( '.fw-le-bm-mt', r.left - ml, r.top - mt, r.width + ml + mr, mt );
			set( '.fw-le-bm-mb', r.left - ml, r.bottom, r.width + ml + mr, mb );
			set( '.fw-le-bm-ml', r.left - ml, r.top, ml, r.height );
			set( '.fw-le-bm-mr', r.right, r.top, mr, r.height );
			set( '.fw-le-bm-pt', r.left, r.top, r.width, pt );
			set( '.fw-le-bm-pb', r.left, r.bottom - pb, r.width, pb );
			set( '.fw-le-bm-pl', r.left, r.top + pt, pl, r.height - pt - pb );
			set( '.fw-le-bm-pr', r.right - pr, r.top + pt, pr, r.height - pt - pb );
			var lbl = d.querySelector( '.fw-le-bm-label' );
			lbl.textContent = 'M ' + [ mt, mr, mb, ml ].map( Math.round ).join( ' ' ) + '   P ' + [ pt, pr, pb, pl ].map( Math.round ).join( ' ' );
			lbl.style.left = r.left + 'px';
			lbl.style.top = Math.max( 2, r.top - mt - 20 ) + 'px';
		},

		select: function ( el, id ) {
			this.activeEl = el;
			this.activeId = id;
			this.setHover( null );
			this.placeActive( el );
			var _m = this.index[ id ] || {};
			this.els.activeLbl.textContent = ( _m.note ? '💬 ' : '' ) + ( _m.label || 'Element' );

			var meta = this.index[ id ] || {};
			// "+ Column" is only meaningful on a section (adds a column to it).
			var isSection = /section$/.test( meta.type || '' );
			if ( this.els.addColBtn ) { this.els.addColBtn.style.display = isSection ? '' : 'none'; }
			this.closeContextMenu();
			this.toShell( 'select', {
				id:    id,
				type:  meta.type,
				label: meta.label
			} );
		},

		/* ---- right-click context menu ---------------------------------- */

		/** Open the full action menu for an item at viewport coords (clamped). */
		openContextMenu: function ( id, x, y ) {
			this.closeContextMenu();
			var self = this;
			var meta = this.index[ id ] || {};
			var isSection = /section$/.test( meta.type || '' );
			var isColumn  = meta.type === 'column';
			var hidden    = hiddenOnDevice( meta, this.device );
			var dev       = DEVICE_LABEL[ this.device ] || 'device';
			var label     = meta.label || 'item';

			var items = [
				{ text: 'Edit',          act: function () { self.toShell( 'edit-request', { id: id } ); } },
				{ text: 'Spacing',       act: function () { self.toShell( 'quick-spacing', { id: id } ); } },
				{ text: 'Duplicate', key: 'Ctrl+D', act: function () { self.toShell( 'duplicate-request', { id: id } ); } },
				{ sep: true },
				{ text: 'Copy', key: 'Ctrl+C', act: function () { self.toShell( 'copy-request', { id: id } ); } },
				{ text: 'Paste', key: 'Ctrl+V', disabled: ! this.hasClipboard, act: function () { self.toShell( 'paste-request', { id: id } ); } },
				{ text: 'Copy Settings', act: function () { self.toShell( 'copy-settings-request', { id: id } ); } },
				{ text: 'Paste Settings', disabled: ! this.hasSettingsClipboard, act: function () { self.toShell( 'paste-settings-request', { id: id } ); } },
				{ sep: true },
				{ text: 'Copy as JSON', act: function () { self.toShell( 'copy-json-request', { id: id } ); } },
				{ text: 'Paste JSON…', act: function () { self.toShell( 'paste-json-request', { id: id } ); } },
				{ text: 'Check contrast', act: function () { self.toShell( 'check-contrast', { id: id } ); } },
				{ text: 'Save as image…', act: function () { self.openImageExport( id ); } },
				{ text: 'Comment…', act: function () { self.toShell( 'collab-comment', { id: id } ); } },
				{ text: 'Note…', act: function () { self.toShell( 'edit-note', { id: id } ); } },
				{ sep: true },
				{ text: ( hidden ? 'Show on ' + dev : 'Hide on ' + dev ), act: function () { self.toggleHidden( id ); } }
			];
			if ( isSection || isColumn ) {
				items.push( { text: 'Save as Template', act: function () { self.toShell( 'save-template-request', { id: id } ); } } );
			}
			// Freeform (7h): layer order of an item placed in a Freeform Div.
			var fEl = document.querySelector( '[data-fw-item-id="' + id + '"]' );
			if ( this.isFreePlaced( fEl ) ) {
				items.push( { sep: true } );
				items.push( { text: 'Bring to front', act: function () { self.freeLayer( fEl, 'front' ); } } );
				items.push( { text: 'Bring forward', act: function () { self.freeLayer( fEl, 'up' ); } } );
				items.push( { text: 'Send backward', act: function () { self.freeLayer( fEl, 'down' ); } } );
				items.push( { text: 'Send to back', act: function () { self.freeLayer( fEl, 'back' ); } } );
			}
			// AI for layout (7e): a section or layout band gets AI proposals, previewed before anything is kept.
			if ( this.aiReady && ( isSection || /^(flexbox|container|row)$/.test( meta.type || '' ) ) ) {
				items.push( { sep: true } );
				items.push( { text: 'Make responsive with AI…', act: function () { self.toShell( 'ai-layout', { id: id, kind: 'responsive' } ); } } );
				items.push( { text: 'Design variations with AI…', act: function () { self.toShell( 'ai-layout', { id: id, kind: 'variations' } ); } } );
			}
			items.push( { sep: true } );
			items.push( { text: 'Delete', key: 'Del', danger: true, act: function () { self.toShell( 'delete-request', { id: id, label: label } ); } } );

			var menu = document.createElement( 'div' );
			menu.className = 'fw-le-ctxmenu';
			items.forEach( function ( it ) {
				if ( it.sep ) {
					var s = document.createElement( 'div' );
					s.className = 'fw-le-ctxmenu__sep';
					menu.appendChild( s );
					return;
				}
				var b = document.createElement( 'button' );
				b.type = 'button';
				b.className = 'fw-le-ctxmenu__item' + ( it.disabled ? ' is-disabled' : '' ) + ( it.danger ? ' is-danger' : '' );
				b.appendChild( document.createTextNode( it.text ) );
				if ( it.key ) {
					var kEl = document.createElement( 'span' );
					kEl.className = 'fw-le-ctxmenu__key';
					kEl.textContent = it.key;
					b.appendChild( kEl );
				}
				if ( ! it.disabled ) {
					b.addEventListener( 'click', function ( e ) {
						e.preventDefault(); e.stopPropagation();
						self.closeContextMenu();
						it.act();
					} );
				}
				menu.appendChild( b );
			} );
			document.body.appendChild( menu );
			this.els.ctxmenu = menu;

			var mw = menu.offsetWidth, mh = menu.offsetHeight;
			menu.style.left = Math.max( 4, Math.min( x, window.innerWidth - mw - 6 ) ) + 'px';
			menu.style.top  = Math.max( 4, Math.min( y, window.innerHeight - mh - 6 ) ) + 'px';

			// Defer the close-on-outside binding so this very click doesn't close it.
			window.setTimeout( function () {
				self._ctxOutside = function ( ev ) {
					if ( ! ( ev.target.closest && ev.target.closest( '.fw-le-ctxmenu' ) ) ) { self.closeContextMenu(); }
				};
				self._ctxKey = function ( ev ) { if ( ev.key === 'Escape' ) { self.closeContextMenu(); } };
				document.addEventListener( 'mousedown', self._ctxOutside, true );
				document.addEventListener( 'keydown', self._ctxKey, true );
				window.addEventListener( 'scroll', self._ctxScroll = function () { self.closeContextMenu(); }, true );
			}, 0 );
		},

		/* ---- save as image (roadmap 7f) ------------------------------------ */

		/** Load the DOM-to-image library once, on first use. */
		loadShotLib: function () {
			if ( window.modernScreenshot ) { return Promise.resolve( window.modernScreenshot ); }
			if ( this._shotLib ) { return this._shotLib; }
			var cfg = window._fwLiveEditorFrame || {};
			this._shotLib = new Promise( function ( resolve, reject ) {
				if ( ! cfg.shotLib ) { reject( new Error( 'no library address' ) ); return; }
				var s = document.createElement( 'script' );
				s.src = cfg.shotLib;
				s.onload = function () { window.modernScreenshot ? resolve( window.modernScreenshot ) : reject( new Error( 'library did not load' ) ); };
				s.onerror = function () { reject( new Error( 'library did not load' ) ); };
				document.head.appendChild( s );
			} );
			var self = this;
			this._shotLib.catch( function () { self._shotLib = null; } );
			return this._shotLib;
		},

		/** The colour actually behind an element: its own background, else the nearest ancestor's, else white. */
		backdropOf: function ( el ) {
			for ( var n = el; n && n.nodeType === 1; n = n.parentElement ) {
				var c = getComputedStyle( n ).backgroundColor;
				if ( c && c !== 'transparent' && ! /^rgba\(.*,\s*0\)$/.test( c ) ) { return c; }
			}
			return '#ffffff';
		},

		/** The small chooser: PNG at 1x / 2x / 3x or SVG, with or without the background. */
		openImageExport: function ( id ) {
			this.closeImageExport();
			var self = this;
			var el = document.querySelector( '[data-fw-item-id="' + id + '"]' );
			if ( ! el ) { return; }
			var meta = this.index[ id ] || {};
			var box = document.createElement( 'div' );
			box.className = 'fw-le-imgx';
			box.setAttribute( 'role', 'dialog' );
			box.setAttribute( 'aria-label', 'Save as image' );
			box.innerHTML =
				'<div class="fw-le-imgx__title">Save as image</div>' +
				'<div class="fw-le-imgx__sub"></div>' +
				'<div class="fw-le-imgx__row">' +
					'<button type="button" data-fmt="png" data-scale="1">PNG 1x</button>' +
					'<button type="button" data-fmt="png" data-scale="2" class="is-primary">PNG 2x</button>' +
					'<button type="button" data-fmt="png" data-scale="3">PNG 3x</button>' +
					'<button type="button" data-fmt="svg" data-scale="1">SVG</button>' +
				'</div>' +
				'<label class="fw-le-imgx__check"><input type="checkbox"> Transparent background</label>' +
				'<div class="fw-le-imgx__status" aria-live="polite"></div>' +
				'<button type="button" class="fw-le-imgx__close" aria-label="Close">&times;</button>';
			var r = el.getBoundingClientRect();
			box.querySelector( '.fw-le-imgx__sub' ).textContent = ( meta.label || 'Element' ) + ' · ' + Math.round( r.width ) + ' × ' + Math.round( r.height ) + ' px';
			document.body.appendChild( box );
			this.els.imgx = box;
			box.addEventListener( 'click', function ( e ) {
				var t = e.target.closest ? e.target.closest( 'button' ) : null;
				if ( ! t ) { return; }
				e.preventDefault(); e.stopPropagation();
				if ( t.classList.contains( 'fw-le-imgx__close' ) ) { self.closeImageExport(); return; }
				if ( t.getAttribute( 'data-fmt' ) ) {
					self.saveAsImage( el, meta, t.getAttribute( 'data-fmt' ), parseInt( t.getAttribute( 'data-scale' ), 10 ) || 1, box.querySelector( 'input' ).checked );
				}
			} );
			this._imgxKey = function ( e ) { if ( e.key === 'Escape' ) { self.closeImageExport(); } };
			document.addEventListener( 'keydown', this._imgxKey, true );
		},

		closeImageExport: function () {
			if ( this.els.imgx ) { this.els.imgx.remove(); this.els.imgx = null; }
			if ( this._imgxKey ) { document.removeEventListener( 'keydown', this._imgxKey, true ); this._imgxKey = null; }
		},

		/**
		 * Render the element to PNG (at 1-3x) or SVG and download it. The editor's own marks are kept out: its overlay
		 * nodes are filtered, and the state classes it puts on page elements (an empty column's dashed box, a drag
		 * placeholder) are taken off for the capture and put back after.
		 */
		saveAsImage: function ( el, meta, fmt, scale, transparent ) {
			var self = this, box = this.els.imgx;
			var status = box ? box.querySelector( '.fw-le-imgx__status' ) : null;
			var say = function ( t ) { if ( status ) { status.textContent = t; } };
			if ( box ) { box.classList.add( 'is-busy' ); }
			say( 'Rendering…' );
			var STATE = [ 'fw-le-empty-col', 'fw-le-collapsed', 'fw-le-nest-target', 'fw-le-editing', 'fw-le-dragging', 'fw-le-drag-placeholder', 'fw-le-selected', 'fw-le-hover' ];
			var stripped = [];
			var strip = function () {
				// The editor's guide outlines and min-heights hang off these body classes: without them the element
				// renders exactly as visitors see it.
				[ 'fw-live-editor-frame-active', 'fw-le-wireframe' ].forEach( function ( c ) {
					if ( document.body.classList.contains( c ) ) { document.body.classList.remove( c ); stripped.push( [ document.body, c ] ); }
				} );
				var nodes = [ el ].concat( Array.prototype.slice.call( el.querySelectorAll( '[class*="fw-le-"]' ) ) );
				nodes.forEach( function ( n ) {
					STATE.forEach( function ( c ) { if ( n.classList && n.classList.contains( c ) ) { n.classList.remove( c ); stripped.push( [ n, c ] ); } } );
				} );
			};
			var restore = function () { stripped.forEach( function ( p ) { p[ 0 ].classList.add( p[ 1 ] ); } ); stripped = []; };
			var bg = transparent ? null : this.backdropOf( el );
			var name = ( String( meta.label || meta.type || 'element' ).toLowerCase().replace( /[^a-z0-9]+/g, '-' ).replace( /^-|-$/g, '' ) || 'element' ) +
				( fmt === 'png' ? '@' + scale + 'x.png' : '.svg' );
			this.loadShotLib().then( function ( lib ) {
				strip();
				var opts = {
					scale: fmt === 'png' ? scale : 1,
					backgroundColor: bg,
					filter: function ( node ) {
						if ( ! node || node.nodeType !== 1 ) { return true; }
						var cls = typeof node.className === 'string' ? node.className : '';
						// Editor UI (overlays, tags, add-buttons) has fw-le- classes and is not a page item.
						return ! ( /(^|\s)fw-le-/.test( cls ) && ! node.hasAttribute( 'data-fw-item-id' ) );
					}
				};
				return ( fmt === 'svg' ? lib.domToSvg( el, opts ) : lib.domToPng( el, opts ) );
			} ).then( function ( url ) {
				restore();
				var a = document.createElement( 'a' );
				a.href = url;
				a.download = name;
				document.body.appendChild( a );
				a.click();
				a.remove();
				say( 'Saved ' + name );
				if ( box ) { box.classList.remove( 'is-busy' ); }
			} ).catch( function ( err ) {
				restore();
				say( 'Could not render this element' + ( err && err.message ? ': ' + err.message : '' ) + '.' );
				if ( box ) { box.classList.remove( 'is-busy' ); }
			} );
		},

		closeContextMenu: function () {
			if ( this.els.ctxmenu ) { this.els.ctxmenu.remove(); this.els.ctxmenu = null; }
			if ( this._ctxOutside ) { document.removeEventListener( 'mousedown', this._ctxOutside, true ); this._ctxOutside = null; }
			if ( this._ctxKey ) { document.removeEventListener( 'keydown', this._ctxKey, true ); this._ctxKey = null; }
			if ( this._ctxScroll ) { window.removeEventListener( 'scroll', this._ctxScroll, true ); this._ctxScroll = null; }
		},

		/** Is the active item hidden on the previewed device? (for the menu label) */
		isActiveHidden: function () {
			var meta = this.activeId ? this.index[ this.activeId ] : null;
			return hiddenOnDevice( meta, this.device );
		},

		/** Toggle the active item's visibility on the PREVIEWED device. Optimistic:
		 *  flip the local responsive_hide map + dim, then tell the shell to persist
		 *  it into the model's `responsive_hide` option. */
		toggleHidden: function ( id ) {
			var meta = this.index[ id ];
			if ( ! meta ) { return; }
			var cls = DEVICE_HIDE[ this.device ] || DEVICE_HIDE.desktop;
			// Empty default arrives as an array ([]); writing a string key to it is
			// lost on serialize — so only reuse a real (non-array) object map.
			var rh = ( meta.responsiveHide && ! Array.isArray( meta.responsiveHide )
				&& typeof meta.responsiveHide === 'object' ) ? meta.responsiveHide : {};
			var want = ! rh[ cls ];
			if ( want ) { rh[ cls ] = true; } else { delete rh[ cls ]; }
			meta.responsiveHide = rh;
			this.applyHiddenMark( id );
			this.toShell( 'toggle-hidden', { id: id, device: this.device, hidden: want } );
		},

		/** Dim a single id if it's hidden on the previewed device. */
		applyHiddenMark: function ( id ) {
			var el = document.querySelector( '[data-fw-item-id="' + id + '"]' );
			var meta = this.index[ id ];
			if ( el && meta ) { el.classList.toggle( 'fw-le-item-hidden', hiddenOnDevice( meta, this.device ) ); }
		},

		/** Re-apply hidden dimming across the canvas for the previewed device. */
		refreshHiddenMarks: function () {
			var els = document.querySelectorAll( '[data-fw-item-id]' );
			for ( var i = 0; i < els.length; i++ ) {
				var meta = this.index[ els[ i ].getAttribute( 'data-fw-item-id' ) ];
				els[ i ].classList.toggle( 'fw-le-item-hidden', hiddenOnDevice( meta, this.device ) );
			}
		},

		selectParent: function () {
			if ( ! this.activeId ) { return; }
			var parentId = this.index[ this.activeId ] && this.index[ this.activeId ].parentId;
			if ( ! parentId ) { return; }
			var el = document.querySelector( '[data-fw-item-id="' + parentId + '"]' );
			if ( el ) { this.select( el, parentId ); }
		},

		reposition: function () {
			if ( this.activeEl ) { this.placeActive( this.activeEl ); }
			if ( this.hoverEl && this.hoverEl !== this.activeEl ) {
				this.placeBox( this.els.hoverBox, this.hoverEl );
			}
		},

		/* ---- Freeform (roadmap 7h) ----------------------------------------
		 * A Freeform Div (.fw-free) places each child by CSS variables (--fw-x / --fw-w in % of the canvas,
		 * --fw-y in px, --fw-z layer, --fw-o stacked order). Dragging sets them live; on release the box goes
		 * to the shell ('free-boxes'), which stores it in the item's `free_box` att as one undo step. */

		/** The Freeform canvas holding el directly, when it is placing freely (not stacked at this width). */
		freeCanvasOf: function ( el ) {
			var p = el && el.parentElement;
			if ( ! p || ! p.classList || ! p.classList.contains( 'fw-free' ) ) { return null; }
			return window.getComputedStyle( p ).display === 'flex' ? null : p;
		},
		isFreePlaced: function ( el ) {
			return !! ( el && el.nodeType === 1 && el.hasAttribute( 'data-fw-item-id' ) && this.freeCanvasOf( el ) );
		},
		/** The freely placed item a press lands on: the selected one when the press is inside it, else the nearest. */
		freeItemFrom: function ( target ) {
			var c = [];
			if ( this.activeEl && this.activeEl.contains( target ) ) { c.push( this.activeEl ); }
			c.push( target );
			for ( var i = 0; i < c.length; i++ ) {
				for ( var el = c[ i ]; el && el !== document.body; el = el.parentElement ) {
					if ( this.isFreePlaced( el ) ) { return el; }
				}
			}
			return null;
		},
		/** The item's box now: {x %, y px, w %, z}. */
		freeBoxOf: function ( el ) {
			var p = el.parentElement, pr = p.getBoundingClientRect(), r = el.getBoundingClientRect();
			var z = parseInt( el.style.getPropertyValue( '--fw-z' ), 10 );
			return {
				x: Math.round( ( r.left - pr.left ) / pr.width * 10000 ) / 100,
				y: Math.round( r.top - pr.top ),
				w: Math.round( r.width / pr.width * 10000 ) / 100,
				z: isNaN( z ) ? 1 : z
			};
		},
		applyFreeBox: function ( el, b ) {
			el.classList.add( 'fw-free-item' );
			el.style.setProperty( '--fw-x', b.x + '%' );
			el.style.setProperty( '--fw-y', b.y + 'px' );
			el.style.setProperty( '--fw-w', b.w + '%' );
			el.style.setProperty( '--fw-z', String( b.z ) );
			el.style.setProperty( '--fw-o', String( Math.max( 0, b.y ) * 100 + Math.max( 0, Math.min( 99, Math.round( b.x ) ) ) ) );
		},
		startFreeDrag: function ( e, el, mode ) {
			var p = el.parentElement, self = this;
			var pr = p.getBoundingClientRect(), r = el.getBoundingClientRect();
			var sibs = [];
			Array.prototype.forEach.call( p.children, function ( c ) {
				if ( c !== el && c.hasAttribute && c.hasAttribute( 'data-fw-item-id' ) ) {
					var q = c.getBoundingClientRect();
					sibs.push( { l: q.left - pr.left, t: q.top - pr.top, w: q.width, h: q.height } );
				}
			} );
			var d = this.freeDrag = {
				el: el, id: el.getAttribute( 'data-fw-item-id' ), p: p, pr: pr, mode: mode, sibs: sibs,
				sx: e.clientX, sy: e.clientY, l: r.left - pr.left, t: r.top - pr.top, w: r.width, h: r.height,
				box: null, moved: false, z: this.freeBoxOf( el ).z
			};
			d.move = function ( ev ) { self.onFreeMove( ev ); };
			d.up   = function ( ev ) { self.onFreeUp( ev ); };
			window.addEventListener( 'pointermove', d.move, true );
			window.addEventListener( 'pointerup', d.up, true );
			window.addEventListener( 'pointercancel', d.up, true );
			if ( mode === 'resize' ) { e.preventDefault(); }
		},
		onFreeMove: function ( e ) {
			var d = this.freeDrag;
			if ( ! d ) { return; }
			var dx = e.clientX - d.sx, dy = e.clientY - d.sy;
			if ( ! d.moved ) {
				if ( Math.abs( dx ) + Math.abs( dy ) < 4 ) { return; }
				d.moved = true;
				document.documentElement.classList.add( 'fw-le-free-dragging' );
				this.els.activeBox.style.display = 'none';
				this.els.hoverBox.style.display = 'none';
				this.els.resize.style.display = 'none';
			}
			e.preventDefault();
			var W = d.pr.width, H = d.p.clientHeight, snap = ! e.altKey, T = 6, gx = null, gy = null;
			var xs = [ 0, W / 2, W ], ys = [ 0, H / 2, H ];
			d.sibs.forEach( function ( s ) { xs.push( s.l, s.l + s.w / 2, s.l + s.w ); ys.push( s.t, s.t + s.h / 2, s.t + s.h ); } );
			var best = function ( edges, targets ) {
				var m = null;
				edges.forEach( function ( ed ) {
					targets.forEach( function ( t ) {
						var dd = t - ed;
						if ( Math.abs( dd ) <= T && ( ! m || Math.abs( dd ) < Math.abs( m.d ) ) ) { m = { d: dd, at: t }; }
					} );
				} );
				return m;
			};
			var l = d.l, t = d.t, w = d.w;
			if ( d.mode === 'resize' ) {
				w = Math.max( 24, d.w + dx );
				if ( snap ) { var mr = best( [ l + w ], xs ); if ( mr ) { w += mr.d; gx = mr.at; } }
			} else {
				l = d.l + dx; t = d.t + dy;
				if ( snap ) {
					var mx = best( [ l, l + w / 2, l + w ], xs ); if ( mx ) { l += mx.d; gx = mx.at; }
					var my = best( [ t, t + d.h / 2, t + d.h ], ys ); if ( my ) { t += my.d; gy = my.at; }
				}
			}
			d.box = { x: Math.round( l / W * 10000 ) / 100, y: Math.round( t ), w: Math.round( w / W * 10000 ) / 100, z: d.z };
			this.applyFreeBox( d.el, d.box );
			this.showFreeGuides( d, gx, gy, e );
		},
		onFreeUp: function () {
			var d = this.freeDrag;
			if ( ! d ) { return; }
			window.removeEventListener( 'pointermove', d.move, true );
			window.removeEventListener( 'pointerup', d.up, true );
			window.removeEventListener( 'pointercancel', d.up, true );
			this.freeDrag = null;
			document.documentElement.classList.remove( 'fw-le-free-dragging' );
			this.showFreeGuides( null );
			if ( ! d.moved || ! d.box ) { return; }
			this._freeNoClick = true;
			var self = this;
			window.setTimeout( function () { self._freeNoClick = false; }, 400 );
			this.toShell( 'free-boxes', { items: [ { id: d.id, box: d.box } ] } );
			this.select( d.el, d.id );
		},
		/** Snap guides (a vertical and / or horizontal line across the canvas) and a position read-out. */
		showFreeGuides: function ( d, gx, gy, e ) {
			var root = this.els.root;
			if ( ! this.els.fgx ) {
				this.els.fgx = document.createElement( 'div' ); this.els.fgx.className = 'fw-le-free-guide fw-le-free-guide--v';
				this.els.fgy = document.createElement( 'div' ); this.els.fgy.className = 'fw-le-free-guide fw-le-free-guide--h';
				this.els.ftip = document.createElement( 'div' ); this.els.ftip.className = 'fw-le-free-tip';
				root.appendChild( this.els.fgx ); root.appendChild( this.els.fgy ); root.appendChild( this.els.ftip );
			}
			var pr = d ? d.p.getBoundingClientRect() : null;
			this.els.fgx.style.display = ( d && gx !== null ) ? 'block' : 'none';
			this.els.fgy.style.display = ( d && gy !== null ) ? 'block' : 'none';
			this.els.ftip.style.display = d ? 'block' : 'none';
			if ( ! d ) { return; }
			if ( gx !== null ) { this.els.fgx.style.left = ( pr.left + gx ) + 'px'; this.els.fgx.style.top = pr.top + 'px'; this.els.fgx.style.height = pr.height + 'px'; }
			if ( gy !== null ) { this.els.fgy.style.top = ( pr.top + gy ) + 'px'; this.els.fgy.style.left = pr.left + 'px'; this.els.fgy.style.width = pr.width + 'px'; }
			this.els.ftip.textContent = d.mode === 'resize' ? ( 'W ' + d.box.w + '%' ) : ( 'X ' + d.box.x + '%  Y ' + d.box.y + 'px' );
			this.els.ftip.style.left = ( e.clientX + 14 ) + 'px';
			this.els.ftip.style.top = ( e.clientY + 14 ) + 'px';
		},
		nudgeFree: function ( key, step ) {
			var el = this.activeEl, b = this.freeBoxOf( el ), W = el.parentElement.getBoundingClientRect().width;
			if ( key === 'ArrowLeft' ) { b.x = Math.round( ( b.x - step / W * 100 ) * 100 ) / 100; }
			if ( key === 'ArrowRight' ) { b.x = Math.round( ( b.x + step / W * 100 ) * 100 ) / 100; }
			if ( key === 'ArrowUp' ) { b.y -= step; }
			if ( key === 'ArrowDown' ) { b.y += step; }
			this.applyFreeBox( el, b );
			this.placeActive( el );
			var self = this, id = this.activeId;
			// One undo step per burst of key presses.
			window.clearTimeout( this._freeNudgeT );
			this._freeNudgeT = window.setTimeout( function () { self.toShell( 'free-boxes', { items: [ { id: id, box: self.freeBoxOf( el ) } ] } ); }, 400 );
		},
		/** Layer order among the canvas's items: front / up / down / back. */
		freeLayer: function ( el, how ) {
			var self = this, p = el.parentElement;
			var items = Array.prototype.filter.call( p.children, function ( c ) { return c.hasAttribute && c.hasAttribute( 'data-fw-item-id' ); } );
			var dom = items.slice();
			items.sort( function ( a, b ) { return self.freeBoxOf( a ).z - self.freeBoxOf( b ).z || ( dom.indexOf( a ) - dom.indexOf( b ) ); } );
			var i = items.indexOf( el );
			items.splice( i, 1 );
			var to = how === 'front' ? items.length : how === 'back' ? 0 : how === 'up' ? Math.min( items.length, i + 1 ) : Math.max( 0, i - 1 );
			items.splice( to, 0, el );
			var out = [];
			items.forEach( function ( c, n ) {
				var b = self.freeBoxOf( c );
				if ( b.z !== n + 1 || ! c.classList.contains( 'fw-free-item' ) ) {
					b.z = n + 1;
					self.applyFreeBox( c, b );
					out.push( { id: c.getAttribute( 'data-fw-item-id' ), box: b } );
				}
			} );
			if ( out.length ) { this.toShell( 'free-boxes', { items: out } ); }
		},

		/* ---- Working together (7i): comment pins + other people's selections ---- */
		drawCollab: function () {
			var self = this, root = this.els.root;
			if ( ! root ) { return; }
			if ( ! this._collabBound ) {
				this._collabBound = true;
				var redraw = function () { window.requestAnimationFrame( function () { self.drawCollab(); } ); };
				window.addEventListener( 'scroll', redraw, true );
				window.addEventListener( 'resize', redraw );
				setInterval( redraw, 1500 ); // content that moves on its own (images loading, animations)
			}
			var layer = this.els.collab;
			if ( ! layer ) {
				layer = this.els.collab = document.createElement( 'div' );
				layer.className = 'fw-le-collab';
				root.appendChild( layer );
			}
			var html = '';
			( this.collabUsers || [] ).forEach( function ( u ) {
				var el = document.querySelector( '[data-fw-item-id="' + u.id + '"]' );
				if ( ! el ) { return; }
				var r = el.getBoundingClientRect();
				if ( r.bottom < 0 || r.top > window.innerHeight ) { return; }
				html += '<div class="fw-le-collab__sel" style="top:' + r.top + 'px;left:' + r.left + 'px;width:' + r.width + 'px;height:' + r.height + 'px;--c:' + u.color + '"><span>' + String( u.name ).replace( /[<>&"]/g, '' ) + '</span></div>';
			} );
			( this.collabPins || [] ).forEach( function ( p ) {
				var el = document.querySelector( '[data-fw-item-id="' + p.id + '"]' );
				if ( ! el ) { return; }
				var r = el.getBoundingClientRect();
				if ( r.bottom < 0 || r.top > window.innerHeight ) { return; }
				html += '<span role="button" tabindex="0" class="fw-le-collab__pin" data-id="' + p.id + '" style="top:' + Math.max( 4, r.top - 12 ) + 'px;left:' + Math.max( 4, Math.min( window.innerWidth - 34, r.right - 16 ) ) + 'px" title="' + p.n + ' comment' + ( p.n === 1 ? '' : 's' ) + ' — click to open">' + p.n + '</span>';
			} );
			layer.innerHTML = html;
			if ( ! layer._bound ) {
				layer._bound = true;
				layer.addEventListener( 'click', function ( e ) {
					var b = e.target.closest( '.fw-le-collab__pin' );
					if ( b ) { e.preventDefault(); e.stopPropagation(); self.toShell( 'collab-open-thread', { id: b.getAttribute( 'data-id' ) } ); }
				} );
				layer.addEventListener( 'keydown', function ( e ) {
					var b = e.target.closest && e.target.closest( '.fw-le-collab__pin' );
					if ( b && ( e.key === 'Enter' || e.key === ' ' ) ) { e.preventDefault(); self.toShell( 'collab-open-thread', { id: b.getAttribute( 'data-id' ) } ); }
				} );
			}
		},

		placeActive: function ( el ) {
			var r = this.placeBox( this.els.activeBox, el );
			this.els.activeBox.setAttribute( 'data-tag-below', r.top < 28 ? '1' : '0' );
			this.updateResizeHandle();
		},

		/** Show + position the column resize grip on the right edge of the selected
		 *  column (hidden for any non-column selection or while dragging it). */
		updateResizeHandle: function () {
			var h = this.els.resize;
			if ( ! h ) { return; }
			var meta = this.activeId ? this.index[ this.activeId ] : null;
			if ( this.activeEl && ! this.freeDrag && this.isFreePlaced( this.activeEl ) ) {
				var rf = this.activeEl.getBoundingClientRect();
				h.style.display = 'block';
				h.title = 'Drag to change the width (Alt: no snapping)';
				h.style.top  = ( rf.top + rf.height / 2 - 18 ) + 'px';
				h.style.left = ( rf.right - 6 ) + 'px';
				return;
			}
			h.title = 'Drag to resize (12-column grid)';
			if ( ! this.activeEl || ! meta || meta.type !== 'column' || this.colResize ) {
				h.style.display = 'none';
				return;
			}
			var rc = this.activeEl.getBoundingClientRect();
			h.style.display = 'block';
			h.style.top  = ( rc.top + rc.height / 2 - 18 ) + 'px';
			h.style.left = ( rc.right - 6 ) + 'px';
		},

		placeBox: function ( box, el ) {
			var r = el.getBoundingClientRect();
			box.style.display = 'block';
			box.style.top    = r.top + 'px';
			box.style.left   = r.left + 'px';
			box.style.width  = r.width + 'px';
			box.style.height = r.height + 'px';
			return r;
		}
	};

	$( function () {
		fwLiveEditorFrame.init();
	} );

	window.fwLiveEditorFrame = fwLiveEditorFrame;

} )( jQuery );
