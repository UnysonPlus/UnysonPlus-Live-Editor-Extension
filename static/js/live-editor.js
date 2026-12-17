/**
 * Live Editor — shell app (runs in the editor chrome document).
 *
 * Phase 0: handshake + Exit + working copy of the builder model.
 * Phase 1: reflects canvas selection in the toolbar.
 * Phase 2: opens fw.OptionsModal for the selected item; on change, re-renders
 *          just that item (AJAX) and swaps it into the canvas.
 *
 * Messages are trusted by SOURCE-WINDOW identity (the iframe), not a brittle
 * origin-string match, and sent with a permissive targetOrigin (both documents
 * are same-site by construction). Verbose tracing is on (DEBUG) while we
 * stabilise the handshake.
 */
/* global jQuery, _fwLiveEditor, fw */
( function ( $ ) {
	'use strict';

	var cfg   = window._fwLiveEditor || {};
	var NS    = 'fw-live-editor';
	var DEBUG = true;
	var HISTORY_MAX = 60;

	// Early error capture for the diagnostics HUD (a conflicting plugin's exception
	// in the shell would otherwise only show in the console).
	var SHELL_ERRORS = [];
	window.addEventListener( 'error', function ( e ) {
		SHELL_ERRORS.push( ( e.message || 'error' ) + ' @ ' + ( e.filename || '?' ).replace( /^.*\//, '' ) + ':' + ( e.lineno || 0 ) );
		if ( SHELL_ERRORS.length > 25 ) { SHELL_ERRORS.shift(); }
	}, true );

	var LEAF_LABELS = {
		text_block:      'Text',
		special_heading: 'Heading',
		media_image:     'Image',
		button:          'Button',
		icon_box:        'Icon Box'
	};

	function titleize( slug ) {
		return String( slug || 'Element' )
			.replace( /[_-]+/g, ' ' )
			.replace( /\b\w/g, function ( c ) { return c.toUpperCase(); } );
	}

	/**
	 * Toast helper. fw.notify (from the framework runtime) is NOT a guaranteed
	 * dependency inside the live-editor shell, so fall back to a blocking
	 * alert() when it isn't present. Reference window.fw (not bare fw) so an
	 * absent global doesn't throw a ReferenceError.
	 *
	 * @param {String} msg
	 * @param {String} [type] 'info' (default) | 'success' | 'warning' | 'error'
	 */
	function notify( msg, type ) {
		if ( window.fw && window.fw.notify ) {
			window.fw.notify( msg, type || 'info' );
		} else {
			window.alert( msg );
		}
	}

	function labelFor( node ) {
		if ( ! node ) { return 'Element'; }
		if ( node.atts && typeof node.atts._le_label === 'string' && node.atts._le_label.trim() ) { return node.atts._le_label.trim(); }
		var t = node.type;
		if ( t === 'column' ) { return 'Column'; }
		if ( t === 'row' ) { return 'Row'; }
		if ( t === 'flexbox' ) {
			var htag = ( node.atts && node.atts.html_tag ) || 'div';
			if ( htag === 'section' ) { return 'Section'; }
			var disp = ( node.atts && node.atts.display ) || 'flex';
			return disp === 'grid' ? 'Grid' : ( disp === 'block' ? 'Block' : 'Flexbox' );
		}
		if ( t === 'section' || /section$/.test( t ) ) { return 'Section'; }
		var sc = node.shortcode || t;
		return LEAF_LABELS[ sc ] || titleize( sc );
	}

	function tagFor( node ) {
		return node.shortcode || node.type;
	}

	function escHtml( s ) {
		return String( s == null ? '' : s ).replace( /[&<>"']/g, function ( c ) {
			return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ];
		} );
	}

	function isContainer( node ) {
		var t = node.type;
		return t === 'flexbox' || t === 'column' || t === 'row' || t === 'section' || t === 'container' || /section$/.test( t );
	}

	// Preview device → the responsive_hide choice key ("Hide on") that hides at
	// that breakpoint. The eye toggles the key for whichever device is previewed.
	// "Hide on" keeps its three ranges (phone < 768, tablet 768-991, desktop >= 992), so the extra preview sizes fall
	// inside them: Phone landscape with Phone, Desktop / Large / Wide / Full HD with Desktop.
	var DEVICE_HIDE = { desktop: 'hide-md', fullhd: 'hide-md', wide: 'hide-md', large: 'hide-md', laptop: 'hide-md', tablet: 'hide-sm', landscape: 'hide-xs', mobile: 'hide-xs' };
	// Preview device -> the option tabs' device slug (fw-device-tabs.js): the tier that frame shows.
	var DEVICE_TAB = { fullhd: 'xxxl', wide: 'xxl', large: 'xl', laptop: 'lg', tablet: 'md', landscape: 'sml', mobile: 'sm' };
	var TIER_TO_TAB = { base: 'sm', sm: 'sml', md: 'md', lg: 'lg', xl: 'xl', xxl: 'xxl', xxxl: 'xxxl' };

	// Shared copy/paste clipboard (localStorage) — interops with the backend
	// builder, which reads/writes the same key + shape ({ v, item }).
	var CLIPBOARD_KEY = 'fw-pb-clipboard';
	// Separate "copy settings" clipboard: an element's atts minus its content.
	var SETTINGS_KEY  = 'fw-pb-settings-clipboard';
	// Option types treated as CONTENT (excluded from "copy settings").
	var CONTENT_TYPES = { 'text': 1, 'textarea': 1, 'wp-editor': 1, 'wp_editor': 1 };

	/** VISIBLE-text content keys for Find & Replace. Narrower than CONTENT_TYPES:
	 *  a `text` input can hold a URL / CSS id / CSS class, which must never be
	 *  rewritten as prose — so exclude link/url and any *_class / *_id key. Rich
	 *  types (textarea / wp-editor) are always content. */
	var FR_KEY_BLOCK = { css_id: 1, css_class: 1, link: 1, url: 1, href: 1, id: 1, anchor: 1 };

	/** Tags where empty visible text is genuinely a problem (Page check's "No text
	 *  set"). Kept to text-primary elements so visual ones (icon, image, gallery…)
	 *  aren't flagged for legitimately having no text. */
	var TEXT_PRIMARY = {
		special_heading: 1, heading: 1, text_block: 1, button: 1, blockquote: 1,
		list: 1, feature_list: 1, call_to_action: 1, notification: 1, badge: 1,
		highlight_text: 1, animated_heading: 1, tag_list: 1
	};
	function isContentTextKey( key, type ) {
		if ( type === 'textarea' || type === 'wp-editor' || type === 'wp_editor' ) { return true; }
		if ( type !== 'text' ) { return false; }
		if ( /(_class|_id)$/.test( key ) ) { return false; }
		return ! FR_KEY_BLOCK[ key ];
	}

	/** Walk an options tree (array of {id:def} + nested container .options) and
	 *  return a flat map of leaf option id → option type. multi-pickers count as a
	 *  single leaf (their id is a stored value key). */
	function optionLeafTypes( options ) {
		var map = {};
		( function visit( node ) {
			if ( ! node ) { return; }
			if ( Object.prototype.toString.call( node ) === '[object Array]' ) {
				for ( var i = 0; i < node.length; i++ ) { visit( node[ i ] ); }
				return;
			}
			if ( typeof node !== 'object' ) { return; }
			Object.keys( node ).forEach( function ( id ) {
				var def = node[ id ];
				if ( ! def || typeof def !== 'object' ) { return; }
				var isPicker = def.type === 'multi-picker' || !! def.picker;
				if ( isPicker ) { map[ id ] = def.type || 'multi-picker'; return; }
				if ( def.options ) { visit( def.options ); return; } // container
				map[ id ] = def.type || '';
			} );
		} )( options );
		return map;
	}

	// Structural level of an item for copy/paste targeting.
	function kindOf( node ) {
		if ( ! node ) { return 'element'; }
		if ( node.type === 'flexbox' ) { return ( node.atts && node.atts.html_tag === 'section' ) ? 'section' : 'column'; }
		if ( node.type === 'column' ) { return 'column'; }
		if ( /section$/.test( node.type || '' ) ) { return 'section'; }
		return 'element';
	}

	// Twelfths → the page-builder width fraction id (mirrors builder grid.columns).
	var GRID_ID = {
		1: '1_12', 2: '1_6', 3: '1_4', 4: '1_3', 5: '5_12', 6: '1_2',
		7: '7_12', 8: '2_3', 9: '3_4', 10: '5_6', 11: '11_12', 12: '1_1'
	};

	// Width fraction id → twelfths (the inverse, plus the odd 1/5 and auto col).
	var TW_OF = {
		'1_12': 1, '1_6': 2, '1_5': 2, '1_4': 3, '1_3': 4, '5_12': 5, '1_2': 6,
		'7_12': 7, '2_3': 8, '3_4': 9, '5_6': 10, '11_12': 11, '1_1': 12, 'col': 12
	};

	function twOf( width ) { return TW_OF[ width ] || 12; }

	/** Reduced fraction label for a fraction id ("1_2" → "1/2"). */
	function fracOf( id ) { return String( id || '' ).replace( '_', '/' ); }

	/* ---- Insert Grid layouts (parity with the backend Grid-tile picker) ------- */
	var GRID_FR = { '1_1':12,'11_12':11,'5_6':10,'3_4':9,'2_3':8,'7_12':7,'1_2':6,'5_12':5,'1_3':4,'1_4':3,'1_6':2,'1_12':1,'1_5':2.4,'2_5':4.8,'3_5':7.2,'4_5':9.6,'1_7':1.714,'1_8':1.5,'1_9':1.333,'1_10':1.2,'1_11':1.091 };
	function gridFrOf( w ) { return GRID_FR[ w ] || 12; }
	function gridRep( w, n ) { var a = []; for ( var i = 0; i < n; i++ ) { a.push( w ); } return a; }
	function gridLabel( L ) {
		var eq = L.every( function ( w ) { return w === L[ 0 ]; } );
		if ( eq && L.length >= 4 ) { return fracOf( L[ 0 ] ) + ' × ' + L.length; }
		return L.map( fracOf ).join( ' + ' );
	}
	var GRID_GROUPS_LE = [
		{ name: 'Equal', layouts: [
			[ '1_2', '1_2' ], gridRep( '1_3', 3 ), gridRep( '1_4', 4 ), gridRep( '1_5', 5 ), gridRep( '1_6', 6 ),
			gridRep( '1_7', 7 ), gridRep( '1_8', 8 ), gridRep( '1_9', 9 ), gridRep( '1_10', 10 ), gridRep( '1_11', 11 ), gridRep( '1_12', 12 )
		] },
		{ name: 'Two', layouts: [
			[ '1_3', '2_3' ], [ '2_3', '1_3' ], [ '1_4', '3_4' ], [ '3_4', '1_4' ], [ '1_6', '5_6' ], [ '5_6', '1_6' ],
			[ '1_12', '11_12' ], [ '11_12', '1_12' ], [ '5_12', '7_12' ], [ '7_12', '5_12' ],
			[ '2_5', '3_5' ], [ '3_5', '2_5' ], [ '1_5', '4_5' ], [ '4_5', '1_5' ]
		] },
		{ name: 'Three', layouts: [
			[ '1_4', '1_2', '1_4' ], [ '1_6', '2_3', '1_6' ], [ '1_12', '5_6', '1_12' ], [ '5_12', '1_6', '5_12' ],
			[ '1_2', '1_4', '1_4' ], [ '1_4', '1_4', '1_2' ], [ '2_3', '1_6', '1_6' ], [ '1_6', '1_6', '2_3' ],
			[ '1_2', '1_3', '1_6' ], [ '1_6', '1_3', '1_2' ],
			[ '1_5', '3_5', '1_5' ], [ '2_5', '1_5', '2_5' ], [ '3_5', '1_5', '1_5' ], [ '1_5', '1_5', '3_5' ]
		] },
		{ name: 'Four', layouts: [
			[ '1_2', '1_6', '1_6', '1_6' ], [ '1_6', '1_6', '1_6', '1_2' ], [ '1_6', '1_3', '1_3', '1_6' ], [ '1_3', '1_6', '1_6', '1_3' ],
			[ '1_12', '5_12', '5_12', '1_12' ], [ '1_2', '1_4', '1_6', '1_12' ], [ '1_12', '1_6', '1_4', '1_2' ], [ '3_4', '1_12', '1_12', '1_12' ]
		] },
		{ name: 'Five', layouts: [
			[ '1_3', '1_6', '1_6', '1_6', '1_6' ], [ '1_6', '1_6', '1_6', '1_6', '1_3' ], [ '1_6', '1_6', '1_3', '1_6', '1_6' ],
			[ '1_4', '1_4', '1_6', '1_6', '1_6' ], [ '1_6', '1_6', '1_6', '1_4', '1_4' ]
		] }
	];

	/** Even-split N columns across the 12-grid (remainder spread to the first
	 *  columns), returning an array of width fraction ids. Always sums to 12. */
	function evenWidths( count ) {
		count = Math.max( 1, Math.min( 12, count ) );
		var base = Math.floor( 12 / count ), rem = 12 % count, out = [];
		for ( var i = 0; i < count; i++ ) { out.push( GRID_ID[ base + ( i < rem ? 1 : 0 ) ] ); }
		return out;
	}

	/** The array that directly holds a section's column items — the section's
	 *  _items when those are columns, else a contained row's _items (some saved
	 *  trees wrap columns in an explicit row). */
	function columnArrayOf( node ) {
		if ( ! node._items ) { node._items = []; }
		if ( node.type === 'flexbox' ) { return node._items; } // flexbox children live directly in _items (no row wrap)
		var hasCol = node._items.some( function ( it ) { return it && it.type === 'column'; } );
		if ( hasCol || ! node._items.length ) { return node._items; }
		var row = node._items.filter( function ( it ) { return it && it.type === 'row'; } )[ 0 ];
		if ( row ) { if ( ! row._items ) { row._items = []; } return row._items; }
		return node._items;
	}

	// Column-structure presets for the picker. `parts` are flex weights for the
	// thumbnail; `cols` are the width fraction ids the section is built with.
	var LAYOUTS = [
		{ cols: [ '1_1' ],                               parts: [ 12 ] },
		{ cols: [ '1_2', '1_2' ],                        parts: [ 6, 6 ] },
		{ cols: [ '1_3', '1_3', '1_3' ],                 parts: [ 4, 4, 4 ] },
		{ cols: [ '1_4', '1_4', '1_4', '1_4' ],          parts: [ 3, 3, 3, 3 ] },
		{ cols: [ '1_3', '2_3' ],                        parts: [ 4, 8 ] },
		{ cols: [ '2_3', '1_3' ],                        parts: [ 8, 4 ] },
		{ cols: [ '1_4', '3_4' ],                        parts: [ 3, 9 ] },
		{ cols: [ '3_4', '1_4' ],                        parts: [ 9, 3 ] },
		{ cols: [ '1_4', '1_2', '1_4' ],                 parts: [ 3, 6, 3 ] },
		{ cols: [ '1_6', '1_6', '1_6', '1_6', '1_6', '1_6' ], parts: [ 2, 2, 2, 2, 2, 2 ] }
	];

	/** The template granularity ("full" | "section" | "column") an element in the
	 *  injected templates HTML belongs to — read from its wrapping `[data-type]`. */
	function tplTypeOf( $el ) {
		return $el.closest( '.fw-builder-templates-type' ).attr( 'data-type' ) || '';
	}

	/** Index of the top-level item whose unique_id is `id` (or -1). */
	function indexOfId( arr, id ) {
		for ( var i = 0; i < arr.length; i++ ) {
			var it = arr[ i ];
			var iid = ( it && it.atts && it.atts.unique_id ) || ( it && it.unique_id );
			if ( iid === id ) { return i; }
		}
		return -1;
	}

	/** Nav label + type badge for a top-level (section) item. The label is the
	 *  section's CSS ID (its name/anchor) if set, else a positional "Section N".
	 *  The badge is shown only for non-standard section types. */
	function sectionMeta( item, index ) {
		var type = item.type;
		var badge = type === 'bleed_section' ? 'Bleed'
			: type === 'masonry_section' ? 'Masonry'
			: /section$/.test( type || '' ) ? '' // Standard → no badge
			: titleize( type );
		var name = ( item.atts && item.atts.css_id ) ? String( item.atts.css_id ).trim() : '';
		return { label: name || ( 'Section ' + ( index + 1 ) ), badge: badge, named: !! name };
	}

	/** A fresh 32-hex builder unique_id (same shape the builder uses). */
	function generateUid() {
		if ( window.crypto && window.crypto.getRandomValues ) {
			var a = new Uint8Array( 16 ), s = '';
			window.crypto.getRandomValues( a );
			for ( var i = 0; i < a.length; i++ ) { s += ( '0' + a[ i ].toString( 16 ) ).slice( -2 ); }
			return s;
		}
		var h = '';
		for ( var j = 0; j < 32; j++ ) { h += Math.floor( Math.random() * 16 ).toString( 16 ); }
		return h;
	}

	var fwLiveEditor = {
		config: cfg,

		model: ( function () {
			try {
				return JSON.parse( cfg.builder && cfg.builder.json ? cfg.builder.json : '[]' );
			} catch ( e ) {
				window.console && console.error( '[fw-le-shell] bad builder json', e );
				return [];
			}
		} )(),

		index: {},
		frameReady: false,
		frameDiag: null,
		dirty: false,
		modal: null,
		renderTimers: {},
		undoStack: [],
		redoStack: [],
		$: {},

		log: function () {
			if ( DEBUG && window.console && window.console.log ) {
				var a = Array.prototype.slice.call( arguments );
				a.unshift( '[fw-le-shell]' );
				console.log.apply( console, a );
			}
		},

		init: function () {
			this.$.frame  = $( '#fw-le-frame' );
			this.$.status = $( '#fw-le-status' );
			this.$.exit   = $( '#fw-le-exit' );
			this.$.save   = $( '#fw-le-save' );
			this.$.undo   = $( '#fw-le-undo' );
			this.$.redo   = $( '#fw-le-redo' );
			this.$.preview = $( '#fw-le-preview' );
			this.$.backend = $( '#fw-le-backend' );

			this.log( 'init', {
				hasFrame:        this.$.frame.length > 0,
				hasOptionsModal: typeof fw !== 'undefined' && !! ( fw && fw.OptionsModal ),
				items:           this.model.length,
				serverRuntime:   cfg.runtime,   // did PHP enqueue fw / fw-backend-options?
				fwScripts:       Array.prototype.map.call( document.scripts, function ( s ) { return s.src; } )
				                     .filter( function ( s ) { return /\/(fw|backend-options|fw-events)\b|fw\.js/.test( s ); } )
			} );

			this.$.exit.on( 'click', this.onExit.bind( this ) );
			this.$.save.on( 'click', this.onSave.bind( this ) );
			this.$.undo.on( 'click', this.undo.bind( this ) );
			this.$.redo.on( 'click', this.redo.bind( this ) );
			this.$.preview.on( 'click', this.onPreview.bind( this ) );
			this.$.backend.on( 'click', this.onBackend.bind( this ) );

			var self = this;
			$( '#fw-le-devices' ).on( 'click', '.fw-le-device', function () {
				self.setDevice( this.getAttribute( 'data-device' ) );
				self.deviceMenu( false );
			} );
			// The Screen sizes menu (every preview size this site has; 8e).
			$( '#fw-le-devices' ).on( 'click', '.fw-le-devices__toggle', function ( e ) {
				e.stopPropagation();
				self.deviceMenu( $( '.fw-le-devices__menu' ).prop( 'hidden' ) );
			} );
			$( document ).on( 'click keydown', function ( e ) {
				if ( e.type === 'keydown' && e.key !== 'Escape' ) { return; }
				if ( e.type === 'click' && $( e.target ).closest( '.fw-le-devices__more' ).length ) { return; }
				self.deviceMenu( false );
			} );
			// A device tab clicked in an option (fw-device-tabs.js) moves the canvas to that size's frame.
			$( document ).on( 'fw:device-tab', function ( e, tab ) {
				var dev = null;
				$.each( DEVICE_TAB, function ( d, t ) { if ( t === tab ) { dev = d; } } );
				if ( dev && dev !== self.device && $( '#fw-le-devices .fw-le-device[data-device="' + dev + '"]' ).length ) {
					if ( self.device === 'desktop' && self.deviceTab() === tab ) { return; } // Fit already shows it
					self.setDevice( dev, tab );
				}
			} );
			$( '#fw-le-modes' ).on( 'click', '.fw-le-mode[data-mode]', function () {
				if ( this.getAttribute( 'data-mode' ) === 'preview' ) { self.playId = null; self.lastPlayId = self.selectedId || null; }
				self.setMode( this.getAttribute( 'data-mode' ) );
				if ( self.mode === 'preview' ) { self.showPreviewNote( true ); }
			} );
			$( '#fw-le-play' ).on( 'click', function () { self.playSelected(); } );
			this.initTargetPicker();
			// The Preview canvas has no editor bridge; when it loads, bring the played element into view.
			this.$.frame.on( 'load', function () { if ( self.mode === 'preview' ) { self.focusPlayed(); } } );
			this.buildIndex( this.model, null );
			this.buildPanel();
			this.refreshUndoRedo();

			// Brand logo: move it to the far left, before "+ Add" (non-interactive).
			$( '.fw-le-brand' ).prependTo( '#fw-le-toolbar .fw-le-toolbar__group--left' );

			window.addEventListener( 'message', this.onMessage.bind( this ), false );
			$( document ).on( 'keydown', this.onKeydown.bind( this ) );
			this.setupDebug();
			this.setupWheelScroll();
			this.buildZoomControl();

			// The clipboard is shared (localStorage) with the backend builder + other
			// tabs; refresh the Paste control when it changes elsewhere.
			var self2 = this;
			window.addEventListener( 'storage', function ( e ) {
				if ( e.key === CLIPBOARD_KEY ) { self2.refreshPasteState(); }
				else if ( e.key === SETTINGS_KEY ) { self2.refreshSettingsPasteState(); }
			} );

			// Capture the very latest state on tab close (in case it changed since the
			// last timer tick) — sendBeacon survives unload where XHR wouldn't.
			window.addEventListener( 'beforeunload', function () {
				if ( ! self2.dirty || ! navigator.sendBeacon ) { return; }
				var json = JSON.stringify( self2.model );
				if ( json === self2.lastAutosaveJson ) { return; }
				self2.lastAutosaveJson = json;
				try {
					var fd = new FormData();
					fd.append( 'action', cfg.actions.autosave );
					fd.append( 'post_id', cfg.postId );
					fd.append( 'nonce', cfg.nonce );
					fd.append( 'json', json );
					navigator.sendBeacon( cfg.ajaxUrl, fd );
				} catch ( e ) {}
			} );

			this.setStatus( 'connecting', ( cfg.l10n && cfg.l10n.connecting ) || 'Connecting…' );

			// Background recovery autosave: a periodic backup while there are unsaved
			// changes, and a one-time "restore unsaved changes?" prompt on reopen.
			this.lastAutosaveJson = JSON.stringify( this.model );
			var interval = cfg.autosaveInterval || 15000;
			this.autosaveTimer = window.setInterval( this.autosaveTick.bind( this ), interval );
			this.maybeOfferAutosave();
		},

		/** Periodic recovery backup — only when there are unsaved changes that differ
		 *  from the last backup (and not mid-save). */
		autosaveTick: function () {
			if ( ! this.dirty || this.saving ) { return; }
			var json = JSON.stringify( this.model );
			if ( json === this.lastAutosaveJson ) { return; }
			this.lastAutosaveJson = json;
			var self = this;
			this.ajax( cfg.actions.autosave, { json: json }, function ( r ) {
				if ( r && r.success ) {
					self.setStatus( 'autosaved', ( cfg.l10n && cfg.l10n.autoSaved ) || 'Auto Saved' );
				}
			} );
		},

		/** Offer to restore an autosave that's newer than the last real save. */
		maybeOfferAutosave: function () {
			var a = cfg.autosave;
			if ( ! ( a && a.has && a.json ) ) { return; }
			var self = this;
			this.confirm( {
				title:       ( cfg.l10n && cfg.l10n.restoreTitle ) || 'Restore unsaved changes?',
				message:     ( ( cfg.l10n && cfg.l10n.restoreMsg ) || 'We found autosaved changes from %s. Restore them, or discard and keep the last saved version?' ).replace( '%s', a.timeText || '' ),
				confirmText: ( cfg.l10n && cfg.l10n.restore ) || 'Restore',
				cancelText:  ( cfg.l10n && cfg.l10n.discard ) || 'Discard',
				onCancel:    function () { self.discardAutosave(); }
			}, function () { self.restoreAutosave( a.json ); } );
		},

		/** Load an autosaved model into the editor (becomes the working, dirty copy).
		 *  Renders to the canvas if the frame is up; otherwise the frame's init
		 *  handshake picks up the new model. */
		restoreAutosave: function ( json ) {
			var parsed;
			// A corrupt backup (e.g. one written by an older build) can't be restored —
			// clear it so it stops prompting, and bail.
			try { parsed = JSON.parse( json ); } catch ( e ) { window.console && console.error( '[fw-le-shell] autosave parse failed', e ); this.discardAutosave(); return; }
			if ( ! Array.isArray( parsed ) ) { this.discardAutosave(); return; }
			this.model = parsed;
			this.lastAutosaveJson = json;
			this.rebuildIndex();
			this.markDirty();
			this.refreshNavigator();
			// The canvas iframe shows the SAVED page (its DOM is the server-rendered
			// saved content) — `init` only indexes it, it doesn't render the model. So
			// we must re-render the restored model into the canvas. Defer if the frame
			// hasn't announced ready yet (clicking Restore quickly would otherwise be
			// a no-op and you'd keep seeing the saved page).
			if ( this.frameReady ) { this.renderPageToCanvas(); }
			else { this.pendingRender = true; }
		},

		/** Discard the pending autosave (server-side) so it stops prompting. */
		discardAutosave: function () {
			this.ajax( cfg.actions.autosave, { clear: 1 }, function () {} );
		},

		// index[id] = { node, siblings (the array containing node), parentId }.
		// `siblings` lets delete/duplicate splice in/out; rebuild after any
		// structural change so positions stay correct.
		buildIndex: function ( items, parentId ) {
			if ( ! items || ! items.length ) { return; }
			for ( var i = 0; i < items.length; i++ ) {
				var it = items[ i ];
				if ( ! it || typeof it !== 'object' ) { continue; }
				var id = ( it.atts && it.atts.unique_id ) || it.unique_id;
				if ( id ) { this.index[ id ] = { node: it, siblings: items, parentId: parentId }; }
				if ( it._items && it._items.length ) {
					this.buildIndex( it._items, id || parentId );
				}
			}
		},

		rebuildIndex: function () {
			this.index = {};
			this.buildIndex( this.model, null );
		},

		nodeOf: function ( id ) {
			var entry = id && this.index[ id ];
			return entry ? entry.node : null;
		},

		/* ---- messaging -------------------------------------------------- */

		toFrame: function ( type, payload ) {
			var win = this.$.frame.length && this.$.frame[ 0 ].contentWindow;
			if ( win ) {
				if ( type !== 'add-dragover' ) { this.log( 'send → frame', type ); } // high-frequency: skip
				win.postMessage( { ns: NS, type: type, payload: payload }, '*' );
			} else {
				this.log( 'no iframe window to message' );
			}
		},

		onMessage: function ( ev ) {
			var data = ev.data;
			if ( ! data || data.ns !== NS ) { return; }

			var frameWin = this.$.frame.length && this.$.frame[ 0 ].contentWindow;
			if ( ev.source !== frameWin ) {
				this.log( 'drop message (unexpected source)', data.type, 'origin:', ev.origin );
				return;
			}

			if ( data.type !== 'diag' ) { this.log( 'recv', data.type, 'origin:', ev.origin ); } // diag: high-frequency poll

			switch ( data.type ) {
				case 'frame-ready':
					this.onFrameReady();
					break;
				case 'diag':
					this.frameDiag = data.payload;
					this.renderDebug();
					break;
				case 'select':
					this.onSelect( data.payload );
					break;
				case 'edit-request':
					this.onSelect( data.payload );
					this.openEditor( data.payload && data.payload.id );
					break;
				case 'ask-ai':
					this.askAiAboutItem( data.payload && data.payload.id );
					break;
				case 'collab-comment':
				case 'collab-open-thread':
					if ( window.fwLeCollab ) { window.fwLeCollab.onFrame( data.type, data.payload ); }
					break;
				case 'class-origins':
					if ( window.fwLeClasses ) { window.fwLeClasses.onOrigins( data.payload ); }
					break;
				case 'free-boxes':
					this.setFreeBoxes( data.payload && data.payload.items );
					break;
				case 'ai-layout':
					this.aiLayout( data.payload && data.payload.id, data.payload && data.payload.kind );
					break;
				case 'quick-spacing':
					this.openSpacingEditor( data.payload && data.payload.id );
					break;
				case 'copy-json-request':
					this.copyElementJson( data.payload && data.payload.id );
					break;
				case 'paste-json-request':
					this.openPasteJson();
					break;
				case 'check-contrast':
					this.toFrame( 'contrast', { id: ( data.payload && data.payload.id ) || this.selectedId } );
					break;
				case 'contrast-result':
					this.showContrastResult( data.payload );
					break;
				case 'edit-note':
					this.openNote( data.payload && data.payload.id );
					break;
				case 'shortcut':
					this.handleForwardedShortcut( data.payload );
					break;
				case 'duplicate-request':
					this.duplicateItem( data.payload && data.payload.id );
					break;
				case 'delete-request':
					this.confirmDelete( data.payload );
					break;
				case 'move-item':
					this.moveItem( data.payload );
					break;
				case 'add-element':
					this.addElement( data.payload );
					break;
				case 'update-text':
					this.updateText( data.payload );
					break;
				case 'edit-image':
					this.openImagePicker( data.payload && data.payload.id );
					break;
				case 'resize-column':
					this.resizeColumn( data.payload );
					break;
				case 'add-column':
				case 'open-column-picker':
					this.openColumnPicker( data.payload && data.payload.id );
					break;
				case 'open-structure-picker':
					this.openStructurePicker();
					break;
				case 'save-template-request':
					this.saveItemAsTemplate( data.payload && data.payload.id );
					break;
				case 'hover-item':
					this.highlightHoverRow( data.payload && data.payload.id );
					this.prefetchEditor( data.payload && data.payload.id );
					break;
				case 'toggle-hidden':
					this.setItemHidden( data.payload );
					break;
				case 'copy-request':
					this.copyItem( data.payload && data.payload.id );
					break;
				case 'paste-request':
					this.pasteItem( data.payload && data.payload.id );
					break;
				case 'copy-settings-request':
					this.copySettings( data.payload && data.payload.id );
					break;
				case 'paste-settings-request':
					this.pasteSettings( data.payload && data.payload.id );
					break;
				case 'save-request':
					this.onSave();
					break;
				case 'undo':
					this.undo();
					break;
				case 'redo':
					this.redo();
					break;
				default:
					break;
			}
		},

		/* ---- add-element panel (Phase C) ------------------------------- */

		buildPanel: function () {
			var self = this;
			var elements = cfg.elements || [];

			// "Add" toggle in the toolbar.
			this.$.addBtn = $(
				'<button type="button" id="fw-le-add" class="fw-le-btn fw-le-btn--ghost">' +
					'<span class="dashicons dashicons-plus-alt2"></span> ' + ( ( cfg.l10n && cfg.l10n.add ) || 'Add' ) +
				'</button>'
			).prependTo( '#fw-le-toolbar .fw-le-toolbar__group--left' );
			this.$.addBtn.on( 'click', function () {
				var open = ! $( 'body' ).hasClass( 'fw-le-panel-open' );
				self.setAddTarget( null );
				$( 'body' ).removeClass( 'fw-le-nav-open fw-le-tpl-open fw-le-history-open' ).toggleClass( 'fw-le-panel-open', open );
			} );
			// Section structure picker stays available — reached from the in-canvas
			// "+ Add Section" zone (and the blank-page empty state), so no redundant
			// toolbar button competing with the "Sections" navigator below.
			this.buildStructurePicker();

			// "Structure" — a nested navigator tree of the whole page (section → column
			// → element): click any node to select it, expand/collapse, drag sections to
			// reorder, double-click a section to rename (invaluable on long pages).
			this.$.navBtn = $(
				'<button type="button" id="fw-le-nav-btn" class="fw-le-btn fw-le-btn--ghost">' +
					'<span class="dashicons dashicons-editor-ul"></span> ' + ( ( cfg.l10n && cfg.l10n.navigator ) || 'Structure' ) +
				'</button>'
			).insertAfter( this.$.addBtn );
			this.$.navBtn.on( 'click', function () {
				var open = ! $( 'body' ).hasClass( 'fw-le-nav-open' );
				$( 'body' ).removeClass( 'fw-le-panel-open fw-le-tpl-open fw-le-history-open' ).toggleClass( 'fw-le-nav-open', open );
				if ( open ) { self.refreshNavigator(); }
			} );
			this.buildNavigator();

			// "Templates" — save the page / a section / a column as a reusable
			// builder template, and drop saved templates back onto the canvas.
			// Drives the framework's standard fw_builder_templates_* handlers.
			if ( cfg.templates && cfg.templates.enabled ) {
				this.$.tplBtn = $(
					'<button type="button" id="fw-le-tpl-btn" class="fw-le-btn fw-le-btn--ghost">' +
						'<span class="dashicons dashicons-screenoptions"></span> ' + ( ( cfg.l10n && cfg.l10n.templates ) || 'Templates' ) +
					'</button>'
				).insertAfter( this.$.navBtn );
				this.$.tplBtn.on( 'click', function () {
					var open = ! $( 'body' ).hasClass( 'fw-le-tpl-open' );
					$( 'body' ).removeClass( 'fw-le-panel-open fw-le-nav-open fw-le-history-open' ).toggleClass( 'fw-le-tpl-open', open );
					if ( open ) { self.refreshTemplates(); }
				} );
				this.buildTemplatesPanel();
			}

			// "History" — browse + restore previous saved versions of this page.
			this.$.histBtn = $(
				'<button type="button" id="fw-le-hist-btn" class="fw-le-btn fw-le-btn--ghost">' +
					'<span class="dashicons dashicons-backup"></span> ' + ( ( cfg.l10n && cfg.l10n.history ) || 'History' ) +
				'</button>'
			).insertAfter( this.$.tplBtn || this.$.navBtn );
			this.$.histBtn.on( 'click', function () {
				var open = ! $( 'body' ).hasClass( 'fw-le-history-open' );
				$( 'body' ).removeClass( 'fw-le-panel-open fw-le-nav-open fw-le-tpl-open' ).toggleClass( 'fw-le-history-open', open );
				if ( open ) { self.refreshHistory(); }
			} );
			this.buildHistoryPanel();

			var $panel = $(
				'<aside id="fw-le-panel">' +
					'<div class="fw-le-panel__head"><strong>' + ( ( cfg.l10n && cfg.l10n.addElement ) || 'Add Element' ) + '</strong>' +
						'<button type="button" class="fw-le-panel__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-panel__search"><input type="search" placeholder="' + ( ( cfg.l10n && cfg.l10n.search ) || 'Search…' ) + '"></div>' +
					'<div class="fw-le-panel__body"></div>' +
				'</aside>'
			);
			var $body = $panel.find( '.fw-le-panel__body' );

			// Group by tab.
			var groups = {}, order = [];
			elements.forEach( function ( el ) {
				var tab = el.tab || 'Elements';
				if ( ! groups[ tab ] ) { groups[ tab ] = []; order.push( tab ); }
				groups[ tab ].push( el );
			} );

			// Order the groups to mirror the backend Page Builder: Content Elements leads

			// (the Add panel is content-first), then Media / Interactive / Components in the

			// same relative order the backend uses, with Layout + the rest after.

			var TAB_ORDER = { 'Content Elements': 1, 'Media Elements': 2, 'Interactive Elements': 3, 'Components': 4, 'Layout Elements': 5, 'Structure': 6, 'Dynamic Content': 7, 'Header/Footer Elements': 8 };

			order.sort( function ( a, b ) {

				var ia = TAB_ORDER[ a ] || 100, ib = TAB_ORDER[ b ] || 100;

				return ia !== ib ? ia - ib : a.localeCompare( b );

			} );

			order.forEach( function ( tab ) {
				var $grp = $( '<div class="fw-le-panel__group"><div class="fw-le-panel__grouptitle"></div><div class="fw-le-panel__tiles"></div></div>' );
				$grp.find( '.fw-le-panel__grouptitle' ).text( tab );
				var $tiles = $grp.find( '.fw-le-panel__tiles' );
				groups[ tab ].forEach( function ( el ) {
					var $tile = $( '<div class="fw-le-tile"><span class="fw-le-tile__icon"></span><span class="fw-le-tile__title"></span></div>' );
					$tile.attr( 'data-tag', el.tag ).attr( 'data-search', ( el.title + ' ' + el.tag ).toLowerCase() );
					$tile.find( '.fw-le-tile__title' ).text( el.title );
					if ( el.icon ) {
						if ( el.icon.charAt( 0 ) === '<' ) { $tile.find( '.fw-le-tile__icon' ).html( el.icon ); }
						else { $tile.find( '.fw-le-tile__icon' ).html( '<img src="' + el.icon + '" alt="">' ); }
					}
					// Pointer-capture drag (native DnD can't cross the iframe boundary).
					( function ( info ) {
						$tile[ 0 ].addEventListener( 'pointerdown', function ( e ) {
							if ( e.button !== 0 ) { return; }
							self.startPanelDrag( info, e );
						} );
						$tile[ 0 ].addEventListener( 'click', function () {
							if ( self._addTarget ) {
								self.addElement( { tag: info.tag, targetParentId: self._addTarget } );
								self.setAddTarget( null );
								$( 'body' ).removeClass( 'fw-le-panel-open' );
							}
						} );
					} )( { tag: el.tag, title: el.title } );
					$tiles.append( $tile );
				} );
				$body.append( $grp );
			} );

			$panel.find( '.fw-le-panel__close' ).on( 'click', function () { self.setAddTarget( null ); $( 'body' ).removeClass( 'fw-le-panel-open' ); } );
			$panel.find( '.fw-le-panel__search input' ).on( 'input', function () {
				var q = this.value.toLowerCase();
				$panel.find( '.fw-le-tile' ).each( function () {
					this.style.display = ( this.getAttribute( 'data-search' ).indexOf( q ) !== -1 ) ? '' : 'none';
				} );
			} );

			$( '#fw-live-editor-app' ).append( $panel );
		},

		addElement: function ( payload ) {
			payload = payload || {};
			if ( ! payload.tag || ! payload.targetParentId ) { return; }

			var self = this;
			this.ajax( cfg.actions.newItem, { tag: payload.tag }, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new element failed', resp );
					return;
				}
				var item = resp.data.item;
				var id   = ( item.atts && item.atts.unique_id ) || item.unique_id;

				var targetParent = self.index[ payload.targetParentId ];
				if ( ! targetParent ) { return; }
				var node = targetParent.node;
				if ( ! node._items ) { node._items = []; }

				var insertAt = node._items.length;
				if ( payload.beforeId && self.index[ payload.beforeId ] && self.index[ payload.beforeId ].siblings === node._items ) {
					var bi = node._items.indexOf( self.index[ payload.beforeId ].node );
					if ( bi >= 0 ) { insertAt = bi; }
				}
				self.recordHistory();
				node._items.splice( insertAt, 0, item );

				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.toFrame( 'insert-element', {
					html:           resp.data.html,
					targetParentId: payload.targetParentId,
					beforeId:       payload.beforeId,
					id:             id
				} );

				// Open the editor right away so a just-added element can always be
				// configured (many render empty until set up). Text blocks are
				// skipped — they arrive with visible content and are double-click
				// editable.
				if ( item.shortcode !== 'text_block' ) {
					window.setTimeout( function () { self.openEditor( id ); }, 80 );
				}
			} );
		},

		/* ---- structure picker (choose section layout + type) ----------- */

		buildStructurePicker: function () {
			var self = this;
			var l10n = cfg.l10n || {};
			var tiles = cfg.flexboxTiles || [
				{ id: 'section', title: 'Section', html_tag: 'section', display: 'block' },
				{ id: 'block',   title: 'Block',   html_tag: 'div', display: 'block' },
				{ id: 'flexbox', title: 'Flexbox', html_tag: 'div', display: 'flex' },
				{ id: 'grid',    title: 'Grid',    html_tag: 'div', display: 'grid' }
			];
			var icons = { section: '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="2" y="9" width="56" height="22" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>', block: '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="14" y="9" width="32" height="22" rx="5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>', flexbox: '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="4" y="12" width="14" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="22" y="12" width="14" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="40" y="12" width="16" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>', grid: '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="4" y="6" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="23" y="6" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="42" y="6" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="4" y="22" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="23" y="22" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="42" y="22" width="14" height="12" rx="1.5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>' };
			var $pick = this.$.picker = $(
				'<div class="fw-le-picker-backdrop" style="display:none">' +
					'<div class="fw-le-picker" role="dialog" aria-modal="true">' +
						'<div class="fw-le-picker__head">' +
							'<strong>' + ( l10n.structure || 'Choose a structure' ) + '</strong>' +
							'<button type="button" class="fw-le-picker__close" aria-label="Close">&times;</button>' +
						'</div>' +
						'<div class="fw-le-picker__grid fw-le-picker__grid--div"></div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			var $grid = $pick.find( '.fw-le-picker__grid' );
			tiles.forEach( function ( tile ) {
				var $tile = $( '<button type="button" class="fw-le-picker__tile fw-le-picker__tile--div"></button>' )
					.attr( 'data-id', tile.id ).attr( 'title', tile.desc || tile.title )
					.html( '<span class="fw-le-picker__ticon">' + ( icons[ tile.id ] || '' ) + '</span><span class="fw-le-picker__tlabel">' + tile.title + '</span>' );
				$grid.append( $tile );
			} );
			$grid.on( 'click', '.fw-le-picker__tile', function () {
				var id = $( this ).attr( 'data-id' );
				var tile = tiles.filter( function ( x ) { return x.id === id; } )[ 0 ];
				self.closeStructurePicker();
				// The Grid tile opens the column-layout picker first (parity with the backend); the
				// Section / Flexbox tiles drop their empty container straight away.
				if ( id === 'grid' ) { self.openGridPicker(); return; }
				if ( tile ) { self.addFlexbox( { html_tag: tile.html_tag, display: tile.display } ); }
			} );
			$pick.find( '.fw-le-picker__close' ).on( 'click', function () { self.closeStructurePicker(); } );
			$pick.on( 'click', function ( e ) { if ( e.target === $pick[ 0 ] ) { self.closeStructurePicker(); } } );
		},

		openStructurePicker: function () {
			if ( ! this.$.picker ) { this.buildStructurePicker(); }
			this.$.picker.css( 'display', 'flex' );
		},

		closeStructurePicker: function () {
			if ( this.$.picker ) { this.$.picker.hide(); }
		},

		/** Insert a fresh section with the chosen column layout + type at the page
		 *  root. The server builds the section+columns and renders the HTML (with
		 *  structure-correction on); we add the item to the model and drop the HTML
		 *  after the last section (or, on an empty page, the frame appends it). */
		addSection: function ( cols, type ) {
			var self = this;
			var data = {
				cols:         JSON.stringify( cols || [ '1_1' ] ),
				section_type: type || 'section'
			};
			this.ajax( cfg.actions.newSection, data, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new section failed', resp );
					return;
				}
				var item = resp.data.item;
				var id   = ( item.atts && item.atts.unique_id ) || item.unique_id;

				var prevLast = self.model.length ? self.model[ self.model.length - 1 ] : null;
				var afterId  = prevLast ? ( ( prevLast.atts && prevLast.atts.unique_id ) || prevLast.unique_id ) : null;

				self.recordHistory();
				self.model.push( item );
				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.toFrame( 'insert-section', { html: resp.data.html, id: id, afterId: afterId } );
				self.refreshNavigator();

				$( 'body' ).addClass( 'fw-le-panel-open' );
			} );
		},

		/** The page-root id of the LAST section — a classic `section` item OR a Section-tag Flexbox
		 *  (html_tag=section). Used to encapsulate root-added Block / Flexbox / Grid Divs. */
		lastSectionId: function () {
			for ( var i = this.model.length - 1; i >= 0; i-- ) {
				var it = this.model[ i ];
				if ( ! it ) { continue; }
				var t = it.type;
				var isSec = ( t === 'section' || /section$/.test( t )
					|| ( t === 'flexbox' && it.atts && it.atts.html_tag === 'section' ) );
				if ( isSec ) { return ( it.atts && it.atts.unique_id ) || it.unique_id; }
			}
			return null;
		},

		/** Insert a Div structure (Section / Block / Flexbox / Grid preset). SECTION-based root:
		 *  only a Section lives at the page root; a Block / Flexbox / Grid Div is placed INSIDE the
		 *  last section, or — when the page has none yet — a new Section is created to hold it (so a
		 *  bare Div is never orphaned at the root). The optional `done(id)` fires with the new id.
		 *  The server builds + renders each node (structure-correction on); we splice it into the
		 *  model and drop its HTML in the right place. */
		addFlexbox: function ( opts, done ) {
			var self = this;
			opts = opts || {};

			// A Block / Flexbox / Grid Div (html_tag !== section) must be encapsulated in a section.
			if ( opts.html_tag !== 'section' ) {
				var targetId = self.lastSectionId();
				if ( targetId ) { self.insertFlexboxInto( targetId, opts, done ); return; }
				// No section yet → make one, then nest this Div inside it.
				self.addFlexbox( { html_tag: 'section', display: 'block' }, function ( secId ) {
					if ( secId ) { self.insertFlexboxInto( secId, opts, done ); }
					else if ( done ) { done( null ); }
				} );
				return;
			}

			// Section tile → a fresh section at the page root.
			var data = { html_tag: 'section', display: opts.display || 'block' };
			if ( opts.cols && opts.cols.length ) { data.cols = JSON.stringify( opts.cols ); }
			this.ajax( cfg.actions.newFlexbox, data, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new section failed', resp );
					if ( done ) { done( null ); }
					return;
				}
				var item = resp.data.item;
				var id   = ( item.atts && item.atts.unique_id ) || item.unique_id;
				var prevLast = self.model.length ? self.model[ self.model.length - 1 ] : null;
				var afterId  = prevLast ? ( ( prevLast.atts && prevLast.atts.unique_id ) || prevLast.unique_id ) : null;
				self.recordHistory();
				self.model.push( item );
				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.toFrame( 'insert-section', { html: resp.data.html, id: id, afterId: afterId } );
				self.refreshNavigator();
				$( 'body' ).addClass( 'fw-le-panel-open' );
				if ( done ) { done( id ); }
			} );
		},

		/** Build a Div structure and nest it as the last child of `parentId` (a section) — the
		 *  encapsulation target. Mirrors addElement()'s child-insert (splice into _items + the
		 *  frame's `insert-element`), but for a Flexbox/Grid/Block node from `newFlexbox`. */
		insertFlexboxInto: function ( parentId, opts, done ) {
			var self = this;
			opts = opts || {};
			var data = { html_tag: opts.html_tag || 'div', display: opts.display || 'flex' };
			if ( opts.cols && opts.cols.length ) { data.cols = JSON.stringify( opts.cols ); }
			this.ajax( cfg.actions.newFlexbox, data, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new flexbox failed', resp );
					if ( done ) { done( null ); }
					return;
				}
				var item   = resp.data.item;
				var id     = ( item.atts && item.atts.unique_id ) || item.unique_id;
				var target = self.index[ parentId ];
				if ( ! target ) { if ( done ) { done( null ); } return; }
				var node = target.node;
				if ( ! node._items ) { node._items = []; }
				self.recordHistory();
				node._items.push( item );
				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.toFrame( 'insert-element', { html: resp.data.html, targetParentId: parentId, id: id } );
				self.refreshNavigator();
				$( 'body' ).addClass( 'fw-le-panel-open' );
				if ( done ) { done( id ); }
			} );
		},

		/** Insert a Grid Div pre-filled with the chosen column layout (Insert Grid parity). */
		addGrid: function ( cols ) {
			this.addFlexbox( { html_tag: 'div', display: 'grid', cols: cols } );
		},

		/* ---- Insert Grid picker (choose a column layout for the Grid tile) --- */

		/** Shared tabbed "Insert" modal used by BOTH Add Section's Grid tile and Add
		 *  Column. `opts.withBasic` prepends a "Basic" tab holding the Block + Flexbox
		 *  primitives (the flexbox-native replacement for the old bootstrap-twelfths
		 *  column palette); the remaining tabs are the column-count grid presets. When
		 *  `opts.sectionId` is set every choice is inserted INTO that section (a Block /
		 *  Flexbox / Grid Div child); otherwise it drops at the page root (Add Section).
		 *    opts = { title, withBasic, sectionId, activeTab } */
		openInsertPicker: function ( opts ) {
			opts = opts || {};
			var self = this;
			var l10n = cfg.l10n || {};
			var sectionId = opts.sectionId || null;
			if ( this.$.gridPicker ) { this.$.gridPicker.remove(); }

			// Block / Flexbox thumbnails reuse the structure picker's glyph set.
			var BASIC_ICONS = {
				block:   '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="14" y="9" width="32" height="22" rx="5" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>',
				flexbox: '<svg viewBox="0 0 60 40" width="42" height="28"><rect x="4" y="12" width="14" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="22" y="12" width="14" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/><rect x="40" y="12" width="16" height="16" rx="2" fill="#e7ebfc" stroke="#3858e9" stroke-width="2"/></svg>'
			};

			var activeTab = opts.activeTab != null ? String( opts.activeTab ) : ( opts.withBasic ? 'basic' : '0' );
			var tabs = '', panels = '';

			if ( opts.withBasic ) {
				var basicActive = ( activeTab === 'basic' );
				tabs += '<button type="button" class="fw-le-gtab' + ( basicActive ? ' is-active' : '' ) +
					'" data-tab="basic">' + ( l10n.basic || 'Basic' ) + '</button>';
				var btiles =
					'<button type="button" class="fw-le-picker__tile fw-le-picker__tile--div fw-le-btile" data-display="block" title="' + ( l10n.blockDesc || 'A plain block container — children stack.' ) + '">' +
						'<span class="fw-le-picker__ticon">' + BASIC_ICONS.block + '</span><span class="fw-le-picker__tlabel">' + ( l10n.block || 'Block' ) + '</span></button>' +
					'<button type="button" class="fw-le-picker__tile fw-le-picker__tile--div fw-le-btile" data-display="flex" title="' + ( l10n.flexboxDesc || 'A flex container — lay children in a row/column.' ) + '">' +
						'<span class="fw-le-picker__ticon">' + BASIC_ICONS.flexbox + '</span><span class="fw-le-picker__tlabel">' + ( l10n.flexbox || 'Flexbox' ) + '</span></button>';
				panels += '<div class="fw-le-gpanel' + ( basicActive ? ' is-active' : '' ) +
					'" data-panel="basic"><div class="fw-le-picker__grid fw-le-picker__grid--div">' + btiles + '</div></div>';
			}

			GRID_GROUPS_LE.forEach( function ( grp, gi ) {
				var gActive = ( activeTab === String( gi ) );
				tabs += '<button type="button" class="fw-le-gtab' + ( gActive ? ' is-active' : '' ) +
					'" data-tab="' + gi + '">' + grp.name + '</button>';
				var cards = '';
				grp.layouts.forEach( function ( L ) {
					var bars = '';
					L.forEach( function ( w ) { bars += '<span style="flex:' + gridFrOf( w ) + '"></span>'; } );
					cards += '<button type="button" class="fw-le-picker__tile fw-le-coltile fw-le-gtile" data-cols="' + L.join( ',' ) + '">' +
						'<span class="fw-le-picker__cols">' + bars + '</span>' +
						'<span class="fw-le-coltile__lbl">' + gridLabel( L ) + '</span></button>';
				} );
				panels += '<div class="fw-le-gpanel' + ( gActive ? ' is-active' : '' ) +
					'" data-panel="' + gi + '"><div class="fw-le-picker__grid fw-le-picker__grid--col">' + cards + '</div></div>';
			} );

			var $pick = this.$.gridPicker = $(
				'<div class="fw-le-picker-backdrop" style="display:none">' +
					'<div class="fw-le-picker fw-le-picker--col fw-le-picker--grid" role="dialog" aria-modal="true">' +
						'<div class="fw-le-picker__head"><strong>' + ( opts.title || l10n.insert || 'Insert' ) +
							'</strong><button type="button" class="fw-le-picker__close" aria-label="Close">&times;</button></div>' +
						'<div class="fw-le-gtabs">' + tabs + '</div>' +
						'<div class="fw-le-gbody">' + panels + '</div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			var close = function () { $pick.remove(); self.$.gridPicker = null; };
			$pick.on( 'click', '.fw-le-gtab', function () {
				var t = $( this ).attr( 'data-tab' );
				$pick.find( '.fw-le-gtab' ).removeClass( 'is-active' );
				$( this ).addClass( 'is-active' );
				$pick.find( '.fw-le-gpanel' ).removeClass( 'is-active' );
				$pick.find( '.fw-le-gpanel[data-panel="' + t + '"]' ).addClass( 'is-active' );
				$pick.find( '.fw-le-gbody' ).scrollTop( 0 );
			} );
			// Grid preset → a Grid Div pre-filled with the chosen columns.
			$pick.on( 'click', '.fw-le-gtile', function () {
				var cols = $( this ).attr( 'data-cols' ).split( ',' );
				if ( sectionId ) { self.insertFlexboxInto( sectionId, { html_tag: 'div', display: 'grid', cols: cols } ); }
				else { self.addGrid( cols ); }
				close();
			} );
			// Basic primitive → a single Block / Flexbox child.
			$pick.on( 'click', '.fw-le-btile', function () {
				var display = $( this ).attr( 'data-display' ) || 'block';
				if ( sectionId ) { self.insertFlexboxInto( sectionId, { html_tag: 'div', display: display } ); }
				else { self.addFlexbox( { html_tag: 'div', display: display } ); }
				close();
			} );
			$pick.find( '.fw-le-picker__close' ).on( 'click', close );
			$pick.on( 'click', function ( e ) { if ( e.target === $pick[ 0 ] ) { close(); } } );
			$pick.css( 'display', 'flex' );
		},

		/** Add Section → Grid tile: the column-count grid presets, no Basic tab (the
		 *  Section / Block / Flexbox primitives already live on the structure picker). */
		openGridPicker: function () {
			this.openInsertPicker( { title: ( cfg.l10n && cfg.l10n.insertGrid ) || 'Insert Grid', withBasic: false, activeTab: 0 } );
		},

		/* ---- column picker (add a column of a chosen width) ------------ */

		/** Add Column: open the shared tabbed Insert modal scoped to this section, with
		 *  the "Basic" tab (Block / Flexbox primitives) first + active. The old rigid
		 *  bootstrap-twelfths width palette (1/1 … 1/12, Auto, Container) is retired —
		 *  a column is now a flexbox-native Block / Flexbox / Grid Div, drag-resized. */
		openColumnPicker: function ( sectionId ) {
			var entry = sectionId && this.index[ sectionId ];
			if ( ! entry || ! isContainer( entry.node ) ) { return; }
			this.openInsertPicker( {
				title:     ( cfg.l10n && cfg.l10n.insert ) || 'Insert',
				withBasic: true,
				sectionId: sectionId,
				activeTab: 'basic'
			} );
		},

		/** Append a SINGLE column of `width` to a section — exactly like the backend
		 *  builder. Existing columns keep their widths; the page-builder's row
		 *  correction wraps the row when the cumulative width exceeds 12. */
		addColumn: function ( sectionId, width ) {
			var entry = sectionId && this.index[ sectionId ];
			if ( ! entry || ! isContainer( entry.node ) ) { return; }
			var section = entry.node;
			var self = this;
			width = width || '1_1';

			this.ajax( cfg.actions.newColumn, {}, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new column failed', resp );
					return;
				}
				var col = resp.data.item;
				col.width = width;
				var newColId = ( col.atts && col.atts.unique_id ) || col.unique_id;
				self.recordHistory();
				columnArrayOf( section ).push( col );

				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.refreshNavigator();

				self.ajax( cfg.actions.renderItem, { item: JSON.stringify( section ) }, function ( r ) {
					if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
						self.toFrame( 'replace', {
							id:       sectionId,
							html:     r.data.html,
							selectId: newColId   // select + scroll to the new column
						} );
					}
				} );
			} );
		},

		/** Append a Container (a section-level structural wrapper) to a section — like
		 *  the backend Layout Elements "Container". It ships with one full-width column;
		 *  the page-builder's items-corrector lifts the section's loose columns into a
		 *  default container so the new Container sits beside them. */
		addContainer: function ( sectionId ) {
			var entry = sectionId && this.index[ sectionId ];
			if ( ! entry || ! isContainer( entry.node ) ) { return; }
			var section = entry.node;
			var self = this;
			this.ajax( cfg.actions.newContainer, {}, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.item ) ) {
					window.console && console.error( '[fw-le-shell] new container failed', resp );
					return;
				}
				var container = resp.data.item;
				var newId = ( container.atts && container.atts.unique_id ) || container.unique_id;
				self.recordHistory();
				// Flatten the section to LOOSE columns + this container as a section-level
				// sibling. Leaving a bare synthesized row beside the container makes the
				// items-corrector mis-wrap it (the container ends up nested inside a column,
				// whose inner [column] then collides with the parent column tag and leaks
				// [/container][/column]). Loose columns are exactly what the corrector expects.
				var _cols = columnArrayOf( section ).slice();
				section._items = _cols.concat( [ container ] );
				self.rebuildIndex();
				self.markDirty();
				self.syncFrameModel();
				self.refreshNavigator();
				self.ajax( cfg.actions.renderItem, { item: JSON.stringify( section ) }, function ( r ) {
					if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
						self.toFrame( 'replace', { id: sectionId, html: r.data.html, selectId: newId } );
					}
				} );
			} );
		},

		/* ---- section navigator ----------------------------------------- */

		buildNavigator: function () {
			var self = this;
			var l10n = cfg.l10n || {};
			var $nav = this.$.nav = $(
				'<aside id="fw-le-nav">' +
					'<div class="fw-le-panel__head"><strong>' + ( l10n.navigator || 'Structure' ) + '</strong>' +
						'<span class="fw-le-nav__tools">' +
							'<button type="button" class="fw-le-nav__collapse-all dashicons dashicons-editor-contract" title="Collapse all" aria-label="Collapse all"></button>' +
						'</span>' +
						'<button type="button" class="fw-le-panel__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-nav__search">' +
				'<span class="dashicons dashicons-search"></span>' +
				'<input type="text" placeholder="Filter\u2026" aria-label="Filter structure" />' +
			'</div>' +
			'<div class="fw-le-nav__body"></div>' +
				'</aside>'
			).appendTo( '#fw-live-editor-app' );

			$nav.find( '.fw-le-panel__close' ).on( 'click', function () { $( 'body' ).removeClass( 'fw-le-nav-open' ); } );
			$nav.attr( 'tabindex', '-1' );
			if ( ! this._treeKeysBound ) { this._treeKeysBound = true; document.addEventListener( 'keydown', this.onTreeKeydown.bind( this ) ); }

			var $body = $nav.find( '.fw-le-nav__body' );

			// Filter the tree by label as you type.
			$nav.find( '.fw-le-nav__search input' ).on( 'input', function () {
				self._navFilter = this.value || '';
				self.filterTree( self._navFilter );
			} );

			// Collapse-all toggle in the header: if anything is open, collapse every
			// node that has children; if all are already collapsed, expand them again.
			$nav.find( '.fw-le-nav__collapse-all' ).on( 'click', function () {
				var $nodes = $body.find( '.fw-le-tree__node' ).filter( function () {
					return !! this.querySelector( ':scope > .fw-le-tree__children' );
				} );
				var anyOpen = $nodes.filter( function () { return ! this.classList.contains( 'is-collapsed' ); } ).length > 0;
				$nodes.toggleClass( 'is-collapsed', anyOpen );
				this.classList.toggle( 'is-expanded', ! anyOpen );
				this.title = anyOpen ? 'Expand all' : 'Collapse all';
			} );

			// Click a row → select that item (section / column / element) in the canvas.
			$body.on( 'click', '.fw-le-tree__row', function ( e ) {
				if ( e.target.closest( '.fw-le-tree__toggle' ) || e.target.closest( '.fw-le-tree__tail' ) || e.target.closest( '.fw-le-nav__rename' ) ) { return; }
				var node = this.closest( '.fw-le-tree__node' );
				if ( ! node ) { return; }
				if ( node.getAttribute( 'data-default' ) ) { self.toFrame( 'select-item', { id: node.getAttribute( 'data-section' ) } ); return; }
				var cid = node.getAttribute( 'data-id' );
				if ( e.shiftKey && self._selAnchor ) { self.treeSelectRange( self._selAnchor, cid ); }
				else if ( e.ctrlKey || e.metaKey ) { self.treeToggleMulti( cid ); }
				else { self._selAnchor = cid; self.selectedIds = [ cid ]; self.toFrame( 'select-item', { id: cid } ); }
			} );

			// Expand / collapse a node's children.
			$body.on( 'click', '.fw-le-tree__toggle', function ( e ) {
				e.stopPropagation();
				var node = this.closest( '.fw-le-tree__node' );
				if ( node && ! this.classList.contains( 'fw-le-tree__toggle--leaf' ) ) { node.classList.toggle( 'is-collapsed' ); }
			} );

			// Double-click a SECTION label → rename it (writes its CSS ID, which the
			// section view emits as a normalized HTML id/anchor).
			$body.on( 'dblclick', '.fw-le-tree__node--section > .fw-le-tree__row .fw-le-tree__label', function ( e ) {
				e.stopPropagation();
				self.renameSection( this.closest( '.fw-le-tree__node' ), this );
			} );

			// Double-click any OTHER node's label → set a custom display name.
			$body.on( 'dblclick', '.fw-le-tree__node:not(.fw-le-tree__node--section) > .fw-le-tree__row .fw-le-tree__label', function ( e ) {
				e.stopPropagation();
				self.startTreeRename( this.closest( '.fw-le-tree__node' ) );
			} );

			// Pointer drag from the grip reorders a node among its siblings.
			$body.on( 'pointerdown', '.fw-le-tree__grip', function ( e ) {
				e.preventDefault();
				self.startNavDrag( this.closest( '.fw-le-tree__node' ), this, e );
			} );

			// Right-click a row → context menu (copy / paste / duplicate / delete).
			$body.on( 'contextmenu', '.fw-le-tree__row', function ( e ) {
				e.preventDefault();
				var node = this.closest( '.fw-le-tree__node' );
				if ( node ) { self.openTreeMenu( node.getAttribute( 'data-id' ), e.clientX, e.clientY ); }
			} );

			// Hover a tree row → outline that element on the canvas (and vice-versa).
			$body.on( 'mouseenter', '.fw-le-tree__row', function () {
				var n = this.closest( '.fw-le-tree__node' );
				if ( n ) { self.toFrame( 'hover-item', { id: n.getAttribute( 'data-id' ) } ); }
			} );
			$body.on( 'mouseleave', '.fw-le-tree__row', function () {
				self.toFrame( 'hover-item', { id: null } );
			} );

			// Hover quick-actions: visibility / duplicate / delete.
			$body.on( 'click', '.fw-le-tree__act--vis', function ( e ) {
				e.stopPropagation();
				var n = this.closest( '.fw-le-tree__node' );
				if ( n ) { self.toggleNodeVisibility( n.getAttribute( 'data-id' ) ); }
			} );

			$body.on( 'click', '.fw-le-tree__act--lock', function ( e ) {
				e.stopPropagation();
				var n = this.closest( '.fw-le-tree__node' );
				if ( n ) { self.toggleNodeLock( n.getAttribute( 'data-id' ) ); }
			} );

			// "+" on a column → open the Add panel targeted at that column.
			$body.on( 'click', '.fw-le-tree__act--add', function ( e ) {
				e.stopPropagation();
				var n = this.closest( '.fw-le-tree__node' );
				if ( n ) { self.addChildTo( n.getAttribute( 'data-id' ) ); }
			} );

			$body.on( 'click', '.fw-le-tree__act--addcol', function ( e ) {
				e.stopPropagation();
				var target = this.getAttribute( 'data-target' );
				if ( target ) { self.openColumnPicker( target ); }
			} );
			$body.on( 'click', '.fw-le-tree__act--dup', function ( e ) {
				e.stopPropagation();
				var n = this.closest( '.fw-le-tree__node' );
				if ( n ) { self.duplicateItem( n.getAttribute( 'data-id' ) ); }
			} );
			$body.on( 'click', '.fw-le-tree__act--del', function ( e ) {
				e.stopPropagation();
				var n = this.closest( '.fw-le-tree__node' );
				if ( ! n ) { return; }
				var id = n.getAttribute( 'data-id' );
				self.confirmDelete( { id: id, label: labelFor( self.index[ id ] ? self.index[ id ].node : null ) } );
			} );
		},

		/** Is a node locked (excluded from canvas select/edit + tree drag)? */
		isNodeLocked: function ( node ) {
			return !! ( node && node.atts && node.atts._le_locked );
		},

		/** Toggle a node's lock — persists on the item (atts._le_locked) and re-syncs
		 *  the frame so the canvas stops selecting it. */
		toggleNodeLock: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			if ( ! node.atts ) { node.atts = {}; }
			var want = ! this.isNodeLocked( node );
			this.recordHistory();
			if ( want ) { node.atts._le_locked = true; } else { delete node.atts._le_locked; }
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();
		},

		/** Is a node hidden on the currently-previewed device? (responsive_hide map). */
		isNodeHidden: function ( node ) {
			if ( ! node || ! node.atts ) { return false; }
			var rh = node.atts.responsive_hide;
			if ( ! rh || Array.isArray( rh ) || typeof rh !== 'object' ) { return false; }
			var cls = DEVICE_HIDE[ this.device || 'desktop' ] || DEVICE_HIDE.desktop;
			return !! rh[ cls ];
		},

		/** Toggle a node's visibility on the current device from the tree — persists via
		 *  the standard responsive_hide option and dims the canvas element. */
		toggleNodeVisibility: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var want = ! this.isNodeHidden( node );
			this.setItemHidden( { id: id, device: this.device || 'desktop', hidden: want } );
			this.toFrame( 'apply-hidden', { id: id } );
			var row = this.$.nav && this.$.nav[ 0 ].querySelector( '.fw-le-tree__node[data-id="' + id + '"]' );
			if ( row ) {
				row.classList.toggle( 'is-hidden', want );
				var eye = row.querySelector( '.fw-le-tree__act--vis' );
				if ( eye ) {
					eye.classList.toggle( 'dashicons-hidden', want );
					eye.classList.toggle( 'dashicons-visibility', ! want );
					eye.title = want ? 'Show' : 'Hide';
				}
			}
		},

		/** Keyboard nav for the Structure tree (arrows / Enter / Delete). Active only
		 *  while the panel is open and focus isn't in a field. */
		/** Rename a tree node: sections keep their CSS-ID semantics; every other node
		 *  gets an optional custom display label stored on the item (atts._le_label). */
		/** Point the Add panel at a specific container so the next picked element lands
		 *  inside it; updates the panel title. Pass null to clear. */
		setAddTarget: function ( id ) {
			this._addTarget = id || null;
			var panel = document.getElementById( 'fw-le-panel' );
			if ( ! panel ) { return; }
			panel.classList.toggle( 'is-targeting', !! this._addTarget );
			var head = panel.querySelector( '.fw-le-panel__head strong' );
			if ( head ) {
				head.textContent = this._addTarget
					? ( 'Add to ' + labelFor( this.nodeOf( this._addTarget ) ) )
					: ( ( cfg.l10n && cfg.l10n.addElement ) || 'Add Element' );
			}
		},

		/** "+" on a column row: open the Add panel aimed at that column. */
		addChildTo: function ( parentId ) {
			if ( ! parentId ) { return; }
			$( 'body' ).removeClass( 'fw-le-nav-open fw-le-tpl-open fw-le-history-open' ).addClass( 'fw-le-panel-open' );
			this.setAddTarget( parentId );
		},

		startTreeRename: function ( nodeEl ) {
			if ( ! nodeEl ) { return; }
			var labelEl = nodeEl.querySelector( ':scope > .fw-le-tree__row > .fw-le-tree__label' );
			if ( ! labelEl ) { return; }
			if ( nodeEl.classList.contains( 'fw-le-tree__node--section' ) ) { this.renameSection( nodeEl, labelEl ); }
			else { this.renameNode( nodeEl, labelEl ); }
		},

		renameNode: function ( nodeEl, labelEl ) {
			var id = nodeEl.getAttribute( 'data-id' );
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var self = this;
			var current = ( node.atts && typeof node.atts._le_label === 'string' ) ? node.atts._le_label : '';
			var $input = $( '<input type="text" class="fw-le-nav__rename" />' ).val( current ).attr( 'placeholder', 'Custom name\u2026' );
			$( labelEl ).replaceWith( $input );
			$input.trigger( 'focus' ).trigger( 'select' );
			var done = false;
			var commit = function ( save ) {
				if ( done ) { return; }
				done = true;
				if ( save ) {
					var val = ( $input.val() || '' ).trim();
					if ( ! node.atts ) { node.atts = {}; }
					var cur = ( typeof node.atts._le_label === 'string' ) ? node.atts._le_label : '';
					if ( cur !== val ) {
						self.recordHistory();
						if ( val ) { node.atts._le_label = val; } else { delete node.atts._le_label; }
						self.markDirty();
						self.rebuildIndex();
						self.syncFrameModel();
					}
				}
				self.refreshNavigator();
			};
			$input.on( 'blur', function () { commit( true ); } );
			$input.on( 'keydown', function ( ev ) {
				if ( ev.key === 'Enter' ) { ev.preventDefault(); commit( true ); }
				else if ( ev.key === 'Escape' ) { ev.preventDefault(); commit( false ); }
			} );
		},

		onTreeKeydown: function ( e ) {
			if ( ! document.body.classList.contains( 'fw-le-nav-open' ) ) { return; }
			var t = e.target, tag = t && t.tagName;
			if ( tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ( t && t.isContentEditable ) ) { return; }
			var key = e.key, id = this.selectedId;
			if ( key === 'ArrowDown' || key === 'ArrowUp' ) {
				e.preventDefault(); this.moveTreeSelection( key === 'ArrowDown' ? 1 : -1 );
			} else if ( key === 'ArrowRight' ) {
				e.preventDefault(); this.treeExpandOrInto( id, true );
			} else if ( key === 'ArrowLeft' ) {
				e.preventDefault(); this.treeExpandOrInto( id, false );
			} else if ( key === 'Enter' ) {
				var n = id && this._treeNodeEl( id );
				if ( n && this.startTreeRename ) { e.preventDefault(); this.startTreeRename( n ); }
			} else if ( key === 'Delete' || key === 'Backspace' ) {
				if ( id ) { e.preventDefault(); this.bulkDelete(); }
			}
		},

		_treeNodeEl: function ( id ) {
			if ( ! this.$.nav ) { return null; }
			return this.$.nav[ 0 ].querySelector( '.fw-le-tree__node[data-id="' + id + '"]' );
		},

		/** Visible (not collapsed / not filtered-out) tree nodes, top-to-bottom. */
		_visibleTreeNodes: function () {
			if ( ! this.$.nav ) { return []; }
			var body = this.$.nav[ 0 ].querySelector( '.fw-le-nav__body' );
			if ( ! body ) { return []; }
			return Array.prototype.filter.call( body.querySelectorAll( '.fw-le-tree__node' ), function ( n ) {
				var r = n.querySelector( ':scope > .fw-le-tree__row' );
				return r && r.offsetParent !== null && n.style.display !== 'none';
			} );
		},

		moveTreeSelection: function ( dir ) {
			var rows = this._visibleTreeNodes();
			if ( ! rows.length ) { return; }
			var idx = -1;
			for ( var i = 0; i < rows.length; i++ ) { if ( rows[ i ].getAttribute( 'data-id' ) === this.selectedId ) { idx = i; break; } }
			var next = idx < 0 ? 0 : Math.max( 0, Math.min( rows.length - 1, idx + dir ) );
			var nid = rows[ next ].getAttribute( 'data-id' );
			if ( nid ) { this.toFrame( 'select-item', { id: nid } ); }
		},

		/** Right arrow: expand a collapsed node, else dive to its first child. Left
		 *  arrow: collapse an open node, else climb to its parent. */
		treeExpandOrInto: function ( id, into ) {
			var n = id && this._treeNodeEl( id );
			if ( ! n ) { return; }
			var kids = n.querySelector( ':scope > .fw-le-tree__children' );
			var collapsed = n.classList.contains( 'is-collapsed' );
			if ( into ) {
				if ( kids && collapsed ) { n.classList.remove( 'is-collapsed' ); return; }
				var first = kids && kids.querySelector( ':scope > .fw-le-tree__node' );
				if ( first ) { this.toFrame( 'select-item', { id: first.getAttribute( 'data-id' ) } ); }
			} else {
				if ( kids && ! collapsed ) { n.classList.add( 'is-collapsed' ); return; }
				var parent = n.parentNode && n.parentNode.closest( '.fw-le-tree__node' );
				if ( parent ) { this.toFrame( 'select-item', { id: parent.getAttribute( 'data-id' ) } ); }
			}
		},

		/** Category of a tree node: 'section', 'column', or 'element' (leaf). */
		_nodeCat: function ( n ) {
			// A stamped data-cat (set from the MODEL in renderTreeNode) is authoritative —
			// it's the only way to tell a Section-tag Flexbox (type 'flexbox',
			// atts.html_tag==='section') apart from a plain Flexbox, since both share the
			// same data-type. Without it such a root section classifies as 'element' and
			// gets ZERO drop points at the nav root, so it can't be reordered.
			var c = n && n.getAttribute && n.getAttribute( 'data-cat' );
			if ( c ) { return c; }
			var t = ( n && n.getAttribute && n.getAttribute( 'data-type' ) ) || '';
			if ( /section$/.test( t ) ) { return 'section'; }
			if ( t === 'column' ) { return 'column'; }
			if ( t === 'container' ) { return 'container'; }
			return 'element';
		},

		/** Drag/structure category of a MODEL node (html_tag is visible here, unlike the
		 *  DOM data-type). A Section-tag Flexbox counts as a section — same test
		 *  lastSectionId() uses — so it reorders among the other sections at the root. */
		_modelCat: function ( node ) {
			var t = ( node && node.type ) || '';
			if ( /section$/.test( t ) ) { return 'section'; }
			if ( t === 'flexbox' && node.atts && node.atts.html_tag === 'section' ) { return 'section'; }
			if ( t === 'column' ) { return 'column'; }
			if ( t === 'container' ) { return 'container'; }
			return 'element';
		},

		/** Can a tree container (nav body or a .fw-le-tree__children) hold `cat`? */
		_containerAccepts: function ( containerEl, cat ) {
			if ( ! containerEl ) { return false; }
			if ( containerEl.classList.contains( 'fw-le-nav__body' ) ) { return cat === 'section'; }
			var owner = containerEl.closest( '.fw-le-tree__node' );
			var ot = owner ? ( owner.getAttribute( 'data-type' ) || '' ) : '';
			if ( cat === 'container' ) { return /section$/.test( ot ); }
			if ( cat === 'column' ) { return /section$/.test( ot ) || ot === 'container'; }
			if ( cat === 'element' ) { return ot === 'column'; }
			return false;
		},

		/** Right-click context menu for a tree node — the immediately-doable basics
		 *  (copy / paste / duplicate / delete) mapped to the existing shell ops. */
		/* ---- multi-select + bulk ops ---------------------------------- */

		treeToggleMulti: function ( id ) {
			if ( ! this.selectedIds ) { this.selectedIds = this.selectedId ? [ this.selectedId ] : []; }
			var i = this.selectedIds.indexOf( id );
			if ( i >= 0 ) { this.selectedIds.splice( i, 1 ); } else { this.selectedIds.push( id ); this._selAnchor = id; }
			this.applyMultiHighlight();
		},

		treeSelectRange: function ( a, b ) {
			var rows = this._visibleTreeNodes().map( function ( n ) { return n.getAttribute( 'data-id' ); } );
			var ia = rows.indexOf( a ), ib = rows.indexOf( b );
			if ( ia < 0 || ib < 0 ) { this.selectedIds = [ b ]; this._selAnchor = b; this.toFrame( 'select-item', { id: b } ); return; }
			if ( ia > ib ) { var t = ia; ia = ib; ib = t; }
			this.selectedIds = rows.slice( ia, ib + 1 );
			this.applyMultiHighlight();
		},

		applyMultiHighlight: function () {
			if ( ! this.$.nav ) { return; }
			var body = this.$.nav[ 0 ].querySelector( '.fw-le-nav__body' );
			if ( ! body ) { return; }
			var prev = body.querySelectorAll( '.fw-le-tree__row.is-multi' );
			for ( var i = 0; i < prev.length; i++ ) { prev[ i ].classList.remove( 'is-multi' ); }
			var ids = ( this.selectedIds && this.selectedIds.length > 1 ) ? this.selectedIds : [];
			for ( var j = 0; j < ids.length; j++ ) {
				var n = body.querySelector( '.fw-le-tree__node[data-id="' + ids[ j ] + '"]' );
				var r = n && n.querySelector( ':scope > .fw-le-tree__row' );
				if ( r ) { r.classList.add( 'is-multi' ); }
			}
			var head = this.$.nav[ 0 ].querySelector( '.fw-le-panel__head strong' );
			if ( head ) { head.textContent = ids.length ? ( ids.length + ' selected' ) : ( ( cfg.l10n && cfg.l10n.navigator ) || 'Structure' ); }
		},

		/** Ids a bulk op acts on: the multi-selection if >1, else the single selection. */
		bulkIds: function () {
			if ( this.selectedIds && this.selectedIds.length > 1 ) { return this.selectedIds.slice(); }
			return this.selectedId ? [ this.selectedId ] : [];
		},

		bulkDelete: function () {
			var ids = this.bulkIds();
			if ( ! ids.length ) { return; }
			var self = this;
			if ( ids.length === 1 ) { this.confirmDelete( { id: ids[ 0 ], label: labelFor( this.nodeOf( ids[ 0 ] ) ) } ); return; }
			this.confirm( {
				title:       'Delete ' + ids.length + ' items?',
				message:     'This removes them from the page. You can Exit without saving to undo.',
				confirmText: 'Delete',
				danger:      true
			}, function () {
				ids.forEach( function ( id ) { self.deleteItem( id ); } );
				self.selectedIds = [];
				self.applyMultiHighlight();
			} );
		},

		bulkDuplicate: function () {
			var ids = this.bulkIds(), self = this;
			ids.forEach( function ( id ) { self.duplicateItem( id ); } );
		},

		openTreeMenu: function ( id, x, y ) {
			this.closeTreeMenu();
			var entry = id && this.index[ id ];
			if ( ! entry ) { return; }
			var self = this, label = labelFor( entry.node );
		var multi = !! ( this.selectedIds && this.selectedIds.length > 1 && this.selectedIds.indexOf( id ) >= 0 );
		var nSel = multi ? this.selectedIds.length : 1;
			var hasClip = !! this.readClipboard();
			var items = [
				{ key: 'copy',      label: 'Copy',      icon: 'admin-page' },
				{ key: 'paste',     label: 'Paste',     icon: 'clipboard', disabled: ! hasClip },
				{ key: 'duplicate', label: multi ? ( 'Duplicate ' + nSel ) : 'Duplicate', icon: 'controls-repeat' },
				{ sep: true },
				{ key: 'delete',    label: multi ? ( 'Delete ' + nSel ) : 'Delete', icon: 'trash', danger: true }
			];
			var $m = this._treeMenu = $( '<div class="fw-le-tree-menu" role="menu"/>' );
			items.forEach( function ( it ) {
				if ( it.sep ) { $m.append( '<div class="fw-le-tree-menu__sep"></div>' ); return; }
				$( '<button type="button" class="fw-le-tree-menu__item"/>' )
					.attr( 'data-act', it.key )
					.toggleClass( 'is-disabled', !! it.disabled )
					.toggleClass( 'is-danger', !! it.danger )
					.html( '<span class="dashicons dashicons-' + it.icon + '"></span>' + it.label )
					.appendTo( $m );
			} );
			$m.appendTo( '#fw-live-editor-app' );

			// Clamp to the viewport.
			var mw = $m.outerWidth(), mh = $m.outerHeight();
			if ( x + mw > window.innerWidth - 4 ) { x = window.innerWidth - mw - 4; }
			if ( y + mh > window.innerHeight - 4 ) { y = window.innerHeight - mh - 4; }
			$m.css( { left: Math.max( 4, x ) + 'px', top: Math.max( 4, y ) + 'px' } );

			$m.on( 'click', '.fw-le-tree-menu__item', function () {
				if ( this.classList.contains( 'is-disabled' ) ) { return; }
				var act = this.getAttribute( 'data-act' );
				self.closeTreeMenu();
				if ( act === 'copy' ) { self.copyItem( id ); }
				else if ( act === 'paste' ) { self.pasteItem( id ); }
				else if ( act === 'duplicate' ) { if ( multi ) { self.bulkDuplicate(); } else { self.duplicateItem( id ); } }
				else if ( act === 'delete' ) { if ( multi ) { self.bulkDelete(); } else { self.confirmDelete( { id: id, label: label } ); } }
			} );

			// Dismiss on outside pointerdown or Escape.
			this._treeMenuDismiss = function ( ev ) {
				if ( self._treeMenu && ! self._treeMenu[ 0 ].contains( ev.target ) ) { self.closeTreeMenu(); }
			};
			this._treeMenuKey = function ( ev ) { if ( ev.key === 'Escape' ) { self.closeTreeMenu(); } };
			window.setTimeout( function () { document.addEventListener( 'pointerdown', self._treeMenuDismiss, true ); }, 0 );
			document.addEventListener( 'keydown', this._treeMenuKey, true );
		},

		closeTreeMenu: function () {
			if ( this._treeMenu ) { this._treeMenu.remove(); this._treeMenu = null; }
			if ( this._treeMenuDismiss ) { document.removeEventListener( 'pointerdown', this._treeMenuDismiss, true ); this._treeMenuDismiss = null; }
			if ( this._treeMenuKey ) { document.removeEventListener( 'keydown', this._treeMenuKey, true ); this._treeMenuKey = null; }
		},

		startNavDrag: function ( row, grip, e ) {
			if ( ! row ) { return; }
			if ( this.isNodeLocked( this.nodeOf( row.getAttribute( 'data-id' ) ) ) ) { return; }
			var self = this;
			// Bind to window (not the grip): the row — and the grip inside it — get
			// moved in the DOM during the drag, which drops pointer-capture and would
			// otherwise lose the pointerup. The cursor stays in the panel, so window
			// catches every move/up reliably.
			var d = this._navDrag = {
				row: row, id: row.getAttribute( 'data-id' ),
				container: row.parentNode, cat: this._nodeCat( row ), startY: e.clientY, started: false
			};
			d.move = function ( ev ) { self.onNavDragMove( ev ); };
			d.up   = function ( ev ) { self.onNavDragUp( ev ); };
			window.addEventListener( 'pointermove', d.move, true );
			window.addEventListener( 'pointerup', d.up, true );
			window.addEventListener( 'pointercancel', d.up, true );
		},

		onNavDragMove: function ( e ) {
			var d = this._navDrag;
			if ( ! d ) { return; }

			// Begin only after a small threshold (so a click on the grip still works).
			if ( ! d.started ) {
				if ( Math.abs( e.clientY - d.startY ) < 4 ) { return; }
				d.started = true;
					// The node stays in place and keeps its expanded children; only a
					// "grabbing" style marks it — no clone, no whole-tree collapse. The
					// row the cursor grabbed is the row that moves among its siblings.
					d.row.classList.add( 'fw-le-tree__node--grabbing' );
					this.$.nav.find( '.fw-le-nav__body' ).addClass( 'fw-le-tree--reordering' );
				}

				this.navReorder( e.clientY );
		},

		/** Slide the placeholder gap to where the cursor is, FLIP-animating the rows
		 *  that shift so they smoothly move out of the way. */
		navReorder: function ( clientY ) {
			var d = this._navDrag, self = this, cat = d.cat;
			var body = this.$.nav.find( '.fw-le-nav__body' )[ 0 ];
			if ( ! body ) { return; }

			// Every visible node except the dragged one and its own descendants.
			var all = Array.prototype.filter.call( body.querySelectorAll( '.fw-le-tree__node' ), function ( n ) {
				return n !== d.row && ! d.row.contains( n ) && n.getClientRects().length;
			} );

			// Candidate insertion points: { y, container, ref }. (a) before/after a same-
			// category peer whose parent accepts cat; (b) into a valid empty container.
			var pts = [];
			all.forEach( function ( n ) {
				var row = n.querySelector( ':scope > .fw-le-tree__row' );
				if ( ! row ) { return; }
				var r = row.getBoundingClientRect();
				if ( self._nodeCat( n ) === cat && self._containerAccepts( n.parentNode, cat ) ) {
					pts.push( { y: r.top, container: n.parentNode, ref: n } );
					pts.push( { y: r.bottom, container: n.parentNode, ref: n.nextElementSibling } );
				}
				var nt = n.getAttribute( 'data-type' ) || '';
				var validParent = ( cat === 'element' && nt === 'column' ) || ( cat === 'column' && ( /section$/.test( nt ) || nt === 'container' ) );
				if ( validParent ) {
					var kidsBox = n.querySelector( ':scope > .fw-le-tree__children' );
					var hasCatKid = kidsBox && Array.prototype.some.call( kidsBox.children, function ( c ) {
						return c.classList && c.classList.contains( 'fw-le-tree__node' ) && self._nodeCat( c ) === cat;
					} );
					if ( ! hasCatKid ) { pts.push( { y: r.bottom, container: kidsBox, ref: null, into: n } ); }
				}
			} );
			if ( ! pts.length ) { return; }

			// The insertion point nearest the cursor wins.
			var best = null, bestD = Infinity;
			pts.forEach( function ( p ) { var dd = Math.abs( clientY - p.y ); if ( dd < bestD ) { bestD = dd; best = p; } } );
			if ( ! best ) { return; }

			var container = best.container, ref = best.ref;
			if ( best.into && ! container ) {
				// Materialise a children box so the preview can drop into an empty container.
				container = document.createElement( 'div' );
				container.className = 'fw-le-tree__children';
				best.into.appendChild( container );
				best.into.classList.remove( 'is-collapsed' );
			}
			if ( ! container ) { return; }
			if ( ref && ! ( ref.classList && ref.classList.contains( 'fw-le-tree__node' ) ) ) { ref = null; }

			// Already in place?
			if ( d.row.parentNode === container &&
				( ref === d.row.nextElementSibling || ( ref === null && d.row === container.lastElementChild ) ) ) { return; }

			// FLIP across both the source and destination containers.
			var affected = [];
			[ d.container, container ].forEach( function ( c ) {
				if ( ! c ) { return; }
				Array.prototype.forEach.call( c.children, function ( k ) {
					if ( k.classList && k.classList.contains( 'fw-le-tree__node' ) && affected.indexOf( k ) < 0 ) { affected.push( k ); }
				} );
			} );
			var firsts = affected.map( function ( el ) { return { el: el, top: el.getBoundingClientRect().top }; } );
			if ( ref ) { container.insertBefore( d.row, ref ); }
			else { container.appendChild( d.row ); }
			d.container = container;
			firsts.forEach( function ( f ) {
				var delta = f.top - f.el.getBoundingClientRect().top;
				if ( ! delta ) { return; }
				f.el.style.transition = 'none';
				f.el.style.transform = 'translateY(' + delta + 'px)';
				window.requestAnimationFrame( function () {
					f.el.style.transition = 'transform .16s ease';
					f.el.style.transform = '';
				} );
			} );
		},

		onNavDragUp: function () {
			var d = this._navDrag;
			if ( ! d ) { return; }
			window.removeEventListener( 'pointermove', d.move, true );
			window.removeEventListener( 'pointerup', d.up, true );
			window.removeEventListener( 'pointercancel', d.up, true );
			this._navDrag = null;

			d.row.classList.remove( 'fw-le-tree__node--grabbing' );
				this.$.nav.find( '.fw-le-nav__body' ).removeClass( 'fw-le-tree--reordering' );
				this.$.nav.find( '.fw-le-tree__node' ).css( { transition: '', transform: '' } );
				if ( ! d.started ) { return; }

				// The node is already in its final slot — commit that order. Anchor the
				// insert on the next real sibling node.
				var next = d.row.nextElementSibling;
				while ( next && ! ( next.classList && next.classList.contains( 'fw-le-tree__node' ) ) ) {
					next = next.nextElementSibling;
				}
				var beforeId = next ? next.getAttribute( 'data-id' ) : null;

				if ( d.container.classList.contains( 'fw-le-nav__body' ) ) {
					this.moveSectionTo( d.id, beforeId );          // top-level section
				} else {
					// A column or element — reorder within its parent node.
					var parentNode = d.container.closest( '.fw-le-tree__node' );
				var _pid = parentNode ? ( parentNode.getAttribute( 'data-default' ) ? parentNode.getAttribute( 'data-section' ) : parentNode.getAttribute( 'data-id' ) ) : null;
				this.moveNavItem( d.id, _pid, beforeId );
				}
		},

		/** Commit a navigator reorder of a column / element within its parent,
		 *  reusing the same model engine the canvas drag uses. */
		moveNavItem: function ( id, parentId, beforeId ) {
			if ( ! id || id === beforeId ) { return; }
			var entry = this.index[ id ];
			var oldParentId = entry ? entry.parentId : null;
			this.moveItem( { id: id, targetParentId: parentId, beforeId: beforeId || null } );
			this.refreshNavigator();
			// Re-render the destination subtree (and the source, if it changed) so the
			// canvas reflects the move live. Old parent first so the moved element is
			// never briefly duplicated across the two containers.
			if ( oldParentId && oldParentId !== parentId ) { this.rerenderContainer( oldParentId, null ); }
			this.rerenderContainer( parentId, id );
		},

		/** Re-render a container node (section / column) in the canvas from the current
		 *  model, re-selecting selectId afterwards. Used after a navigator reorder. */
		rerenderContainer: function ( containerId, selectId ) {
			var entry = containerId && this.index[ containerId ];
			if ( ! entry ) { return; }
			var self = this;
			this.ajax( cfg.actions.renderItem, { item: JSON.stringify( entry.node ) }, function ( resp ) {
				if ( resp && resp.success && resp.data && typeof resp.data.html === 'string' ) {
					self.toFrame( 'replace', { id: containerId, html: resp.data.html, selectId: selectId || null, animate: true } );
				} else {
					window.console && console.error( '[fw-le-shell] nav reorder re-render failed', resp );
				}
			} );
		},

		/** Filter the Structure tree by label. A node shows if it matches or contains a
		 *  match; ancestors of matches are revealed. Empty query resets everything. */
		filterTree: function ( q ) {
			if ( ! this.$.nav ) { return; }
			var body = this.$.nav[ 0 ].querySelector( '.fw-le-nav__body' );
			if ( ! body ) { return; }
			q = ( q || '' ).trim().toLowerCase();
			var nodes = body.querySelectorAll( '.fw-le-tree__node' );
			body.classList.toggle( 'is-filtering', !! q );
			if ( ! q ) {
				Array.prototype.forEach.call( nodes, function ( n ) { n.style.display = ''; n.classList.remove( 'is-match' ); } );
				return;
			}
			Array.prototype.forEach.call( nodes, function ( n ) {
				var lbl = n.querySelector( ':scope > .fw-le-tree__row .fw-le-tree__label' );
				n.classList.toggle( 'is-match', !! lbl && lbl.textContent.toLowerCase().indexOf( q ) >= 0 );
			} );
			Array.prototype.forEach.call( nodes, function ( n ) {
				var show = n.classList.contains( 'is-match' ) || !! n.querySelector( '.fw-le-tree__node.is-match' );
				n.style.display = show ? '' : 'none';
				if ( n.classList.contains( 'is-match' ) ) {
					var a = n.parentNode;
					while ( a && a !== body ) {
						if ( a.classList && a.classList.contains( 'fw-le-tree__node' ) ) { a.classList.remove( 'is-collapsed' ); a.style.display = ''; }
						a = a.parentNode;
					}
				}
			} );
		},

		/** Rebuild the Structure tree from the current model. */
		refreshNavigator: function () {
			if ( ! this.$.nav ) { return; }
			var $nb = this.$.nav.find( '.fw-le-nav__body' );
			// Preserve which nodes are collapsed across the rebuild.
			this._navCollapsed = {};
			var self0 = this;
			$nb.find( '.fw-le-tree__node.is-collapsed' ).each( function () {
				var cid = this.getAttribute( 'data-id' ); if ( cid ) { self0._navCollapsed[ cid ] = 1; }
			} );
			var $body = $nb.empty().removeClass( 'fw-le-tree--reordering' );
			var self = this;
			this.model.forEach( function ( item, idx ) {
				var $n = self.renderTreeNode( item, 0, idx );
				if ( $n ) { $body.append( $n ); }
			} );
			if ( ! this.model.length ) {
				$body.append( '<div class="fw-le-nav__empty">' + ( ( cfg.l10n && cfg.l10n.noSections ) || 'No sections yet.' ) + '</div>' );
			}
			// Re-apply the active highlight for the current selection.
			if ( this.selectedId ) { this.highlightTreeRow( this.selectedId, false ); }
			if ( this._navFilter ) { this.filterTree( this._navFilter ); }
			this.applyMultiHighlight();
		},

		/** The children shown under a node in the tree: a section shows its columns
		 *  (unwrapping any row); every other container shows its `_items`. */
		treeChildrenOf: function ( node ) {
			if ( ! node ) { return []; }
			if ( /section$/.test( node.type || '' ) ) {
				var cols = columnArrayOf( node ).filter( function ( c ) { return c && c.type === 'column'; } );
				var out = [ this._defaultContainerNode( node, cols ) ];
				( node._items || [] ).forEach( function ( c ) { if ( c && c.type === 'container' ) { out.push( c ); } } );
				return out;
			}
			if ( node.type === 'container' ) {
				return columnArrayOf( node ).filter( function ( c ) { return c && c.type === 'column'; } );
			}
			return node._items || [];
		},

		/** Synthetic default-container node grouping a section's own columns — presentation
		 *  only (non-draggable, non-deletable); you can still add columns to it. */
		_defaultContainerNode: function ( section, cols ) {
			var sid = ( section.atts && section.atts.unique_id ) || section.unique_id;
			return { type: 'container', _default: true, _sectionId: sid, _items: cols, atts: { unique_id: '__defcont__' + sid } };
		},

		/** A dashicon name for a tree row, by container type or leaf shortcode. */
		treeIcon: function ( node ) {
			var t = node.type || '';
			if ( t === 'masonry_section' ) { return 'grid-view'; }
			if ( /section$/.test( t ) ) { return 'align-wide'; }
			if ( t === 'column' ) { return 'columns'; }
			if ( t === 'container' ) { return 'archive'; }
			if ( t === 'row' ) { return 'menu'; }
			var map = {
				text_block: 'editor-paragraph', special_heading: 'heading', media_image: 'format-image',
				button: 'button', icon: 'star-filled', icon_box: 'screenoptions', blockquote: 'editor-quote',
				notification: 'megaphone', highlight_text: 'admin-customizer', badge: 'tag',
				call_to_action: 'megaphone', team_member: 'groups', gallery: 'format-gallery',
				accordion: 'menu', tabs: 'index-card', testimonials: 'testimonial', posts: 'admin-post'
			};
			return map[ node.shortcode ] || 'media-default';
		},

		/** Render one model node (and its subtree) as a tree node element. */
		renderTreeNode: function ( node, depth, idx ) {
			var id = ( node.atts && node.atts.unique_id ) || node.unique_id;
			if ( ! id ) { return null; }
			var isSection = /section$/.test( node.type || '' );
			var isDefault = node._default === true;
			var isCont = node.type === 'container';
			var kids = this.treeChildrenOf( node ).filter( function ( c ) {
				return c && ( ( c.atts && c.atts.unique_id ) || c.unique_id );
			} );
			var hasKids = kids.length > 0;

			var $node = $( '<div class="fw-le-tree__node"/>' )
				.attr( 'data-id', id )
				.attr( 'data-type', node.type || '' )
				.attr( 'data-cat', this._modelCat( node ) );
			if ( isSection ) { $node.addClass( 'fw-le-tree__node--section' ); }
			if ( isDefault ) { $node.addClass( 'fw-le-tree__node--default' ).attr( 'data-default', '1' ).attr( 'data-section', node._sectionId ); }
			if ( this._navCollapsed && this._navCollapsed[ id ] ) { $node.addClass( 'is-collapsed' ); }

			var $row = $( '<div class="fw-le-tree__row"/>' ).css( 'padding-left', ( 4 + depth * 13 ) + 'px' );
			$row.append( hasKids
				? '<button type="button" class="fw-le-tree__toggle" aria-label="Toggle"></button>'
				: '<span class="fw-le-tree__toggle fw-le-tree__toggle--leaf"></span>' );
			$row.append( '<span class="fw-le-tree__icon dashicons dashicons-' + this.treeIcon( node ) + '"></span>' );

			var meta  = isSection ? sectionMeta( node, idx ) : null;
			var label = isSection ? meta.label : labelFor( node );
			var $label = $( '<span class="fw-le-tree__label"/>' ).text( label );
			if ( isSection ) {
				$label.attr( 'title', ( cfg.l10n && cfg.l10n.renameTip ) || 'Double-click to rename' );
				if ( ! meta.named ) { $label.addClass( 'fw-le-tree__label--placeholder' ); }
			} else {
				$label.attr( 'title', 'Double-click to rename' );
			}
			$row.append( $label );
			if ( node.atts && node.atts._le_note ) {
				$row.append( $( '<span class="fw-le-tree__note dashicons dashicons-testimonial" aria-hidden="true"/>' ).attr( 'title', node.atts._le_note ) );
			}
			if ( isSection && meta.badge ) { $row.append( $( '<span class="fw-le-tree__badge"/>' ).text( meta.badge ) ); }
			// Drag grip at the far right of every row, revealed on hover — reorders
				// the node among its siblings (section, column, or element).
				var _hidden = this.isNodeHidden( node );
			var _add = '';
			if ( node.type === 'column' ) {
				_add = '<button type="button" class="fw-le-tree__act fw-le-tree__act--add dashicons dashicons-plus-alt2" title="Add element"></button>';
			} else if ( isCont ) {
				var _addTarget = isDefault ? node._sectionId : id;
				_add = '<button type="button" class="fw-le-tree__act fw-le-tree__act--addcol dashicons dashicons-plus-alt2" data-target="' + _addTarget + '" title="Add column"></button>';
			}
			if ( isDefault ) {
				$row.append( '<span class="fw-le-tree__tail">' + _add + '</span>' );
			} else {
				var _locked = this.isNodeLocked( node );
				if ( _locked ) { $node.addClass( 'is-locked' ); }
				var _lockBtn = '<button type="button" class="fw-le-tree__act fw-le-tree__act--lock dashicons dashicons-' + ( _locked ? 'lock' : 'unlock' ) + '" title="' + ( _locked ? 'Unlock' : 'Lock' ) + '"></button>';
				if ( _hidden ) { $node.addClass( 'is-hidden' ); }
				$row.append(
					'<span class="fw-le-tree__tail">' + _add + _lockBtn +
						'<button type="button" class="fw-le-tree__act fw-le-tree__act--vis dashicons dashicons-' + ( _hidden ? 'hidden' : 'visibility' ) + '" title="' + ( _hidden ? 'Show' : 'Hide' ) + '"></button>' +
						'<button type="button" class="fw-le-tree__act fw-le-tree__act--dup dashicons dashicons-admin-page" title="Duplicate"></button>' +
						'<button type="button" class="fw-le-tree__act fw-le-tree__act--del dashicons dashicons-trash" title="Delete"></button>' +
						'<span class="fw-le-tree__grip dashicons dashicons-menu" title="Drag to reorder"></span>' +
					'</span>'
				);
			}
			$node.append( $row );

			if ( hasKids ) {
				var $kids = $( '<div class="fw-le-tree__children"/>' );
				var self = this;
				kids.forEach( function ( c, i ) {
					var $c = self.renderTreeNode( c, depth + 1, i );
					if ( $c ) { $kids.append( $c ); }
				} );
				$node.append( $kids );
			}
			return $node;
		},

		/** Highlight the tree row for `id`, expanding its ancestors; optionally scroll
		 *  it into view (when a canvas selection should reveal itself in the tree). */
		/** Mark the tree row for `id` as hover-highlighted (from a canvas hover). */
		highlightHoverRow: function ( id ) {
			if ( ! this.$.nav ) { return; }
			var body = this.$.nav[ 0 ].querySelector( '.fw-le-nav__body' );
			if ( ! body ) { return; }
			var prev = body.querySelector( '.fw-le-tree__row.is-hover' );
			if ( prev ) { prev.classList.remove( 'is-hover' ); }
			if ( ! id ) { return; }
			var n = body.querySelector( '.fw-le-tree__node[data-id="' + id + '"]' );
			var r = n && n.querySelector( ':scope > .fw-le-tree__row' );
			if ( r ) { r.classList.add( 'is-hover' ); }
		},

		highlightTreeRow: function ( id, scroll ) {
			if ( ! this.$.nav || ! id ) { return; }
			var $body = this.$.nav.find( '.fw-le-nav__body' );
			$body.find( '.fw-le-tree__row.is-active' ).removeClass( 'is-active' );
			var root = $body[ 0 ];
			if ( ! root ) { return; }
			var esc  = ( window.CSS && CSS.escape ) ? CSS.escape( id ) : id;
			var node = root.querySelector( '.fw-le-tree__node[data-id="' + esc + '"]' );
			if ( ! node ) { return; }
			var anc = node.parentNode;
			while ( anc && anc !== root ) {
				if ( anc.classList && anc.classList.contains( 'fw-le-tree__node' ) ) { anc.classList.remove( 'is-collapsed' ); }
				anc = anc.parentNode;
			}
			var row = node.querySelector( ':scope > .fw-le-tree__row' );
			if ( row ) {
				row.classList.add( 'is-active' );
				if ( scroll && row.scrollIntoView ) { row.scrollIntoView( { block: 'nearest' } ); }
			}
		},

		/** Inline-rename a section from the navigator. The typed text is stored
		 *  verbatim as the section's CSS ID (so the modal Advanced tab shows it as
		 *  typed); the section view emits it as a normalized `id` (lowercase,
		 *  spaces → dashes). Re-renders the section so the new id takes effect. */
		renameSection: function ( rowEl, labelEl ) {
			if ( ! rowEl ) { return; }
			var id = rowEl.getAttribute( 'data-id' );
			var node = this.nodeOf( id );
			if ( ! node ) { return; }

			var self = this;
			var current = ( node.atts && node.atts.css_id ) || '';
			var $input = $( '<input type="text" class="fw-le-nav__rename" />' )
				.val( current )
				.attr( 'placeholder', 'Section name…' );
			$( labelEl ).replaceWith( $input );
			$input.trigger( 'focus' ).trigger( 'select' );

			var done = false;
			var commit = function ( save ) {
				if ( done ) { return; }
				done = true;
				if ( save ) {
					var val = ( $input.val() || '' ).trim();
					if ( ! node.atts ) { node.atts = {}; }
					if ( ( node.atts.css_id || '' ) !== val ) {
						self.recordHistory();
						node.atts.css_id = val;
						self.markDirty();
						self.renderItem( id ); // re-render so the output id updates
					}
				}
				self.refreshNavigator();
			};

			$input.on( 'blur', function () { commit( true ); } );
			$input.on( 'keydown', function ( ev ) {
				if ( ev.key === 'Enter' ) { ev.preventDefault(); commit( true ); }
				else if ( ev.key === 'Escape' ) { ev.preventDefault(); commit( false ); }
			} );
		},

		/** Reorder a top-level section to sit before `beforeId` (or end if null). */
		moveSectionTo: function ( id, beforeId ) {
			if ( ! id || id === beforeId ) { return; }
			var fromIdx = indexOfId( this.model, id );
			if ( fromIdx < 0 ) { return; }

			this.recordHistory();
			var node = this.model.splice( fromIdx, 1 )[ 0 ];
			var toIdx = beforeId ? indexOfId( this.model, beforeId ) : this.model.length;
			if ( toIdx < 0 ) { toIdx = this.model.length; }
			this.model.splice( toIdx, 0, node );

			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.toFrame( 'move-section', { id: id, beforeId: beforeId || null } );
			this.refreshNavigator();
		},

		/* ---- builder templates (full / section / column) --------------- */

		/** Build the Templates side panel. Its body is filled on demand by
		 *  refreshTemplates() with the framework's standard templates HTML; all
		 *  clicks are delegated (bound once) so re-filling the body keeps working. */
		buildTemplatesPanel: function () {
			var l = cfg.l10n || {};
			var $panel = this.$.tpl = $(
				'<aside id="fw-le-templates">' +
					'<div class="fw-le-panel__head"><strong>' + ( l.templates || 'Templates' ) + '</strong>' +
						'<button type="button" class="fw-le-panel__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-tpl__body"></div>' +
				'</aside>'
			).appendTo( '#fw-live-editor-app' );

			$panel.find( '.fw-le-panel__close' ).on( 'click', function () { $( 'body' ).removeClass( 'fw-le-tpl-open' ); } );
			this.bindTemplatesPanel();
		},

		/* ---- revision history ------------------------------------------ */

		buildHistoryPanel: function () {
			var self = this;
			var l = cfg.l10n || {};
			var $panel = this.$.history = $(
				'<aside id="fw-le-history">' +
					'<div class="fw-le-panel__head"><strong>' + ( l.revisionsTitle || 'Revision History' ) + '</strong>' +
						'<button type="button" class="fw-le-panel__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-history__body"></div>' +
				'</aside>'
			).appendTo( '#fw-live-editor-app' );

			$panel.find( '.fw-le-panel__close' ).on( 'click', function () { $( 'body' ).removeClass( 'fw-le-history-open' ); } );

			// Restore a revision (delegated, bound once).
			$panel.on( 'click', '.fw-le-history__restore', function ( e ) {
				e.preventDefault();
				self.restoreRevision( $( this ).closest( '.fw-le-history__item' ).attr( 'data-id' ) );
			} );
		},

		/** (Re)load the revision list into the History panel. */
		refreshHistory: function () {
			var self = this;
			var l = cfg.l10n || {};
			var $body = this.$.history.find( '.fw-le-history__body' );
			$body.html( '<div class="fw-le-history__loading">' + ( l.loading || 'Loading…' ) + '</div>' );
			this.ajax( cfg.actions.revisions, {}, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && resp.data.revisions ) ) {
					$body.html( '<div class="fw-le-history__error">' + ( l.revisionError || 'Could not load history.' ) + '</div>' );
					return;
				}
				var revs = resp.data.revisions;
				if ( ! revs.length ) {
					$body.html( '<div class="fw-le-history__empty">' + ( l.noRevisions || 'No saved versions yet.' ) + '</div>' );
					return;
				}
				$body.empty();
				revs.forEach( function ( r ) {
					var $row = $(
						'<div class="fw-le-history__item">' +
							'<span class="fw-le-history__dot"></span>' +
							'<span class="fw-le-history__meta"><span class="fw-le-history__when"></span><span class="fw-le-history__who"></span></span>' +
							( r.current
								? '<span class="fw-le-history__badge">' + ( l.current || 'Current' ) + '</span>'
								: '<button type="button" class="fw-le-history__restore">' + ( l.restore || 'Restore' ) + '</button>' ) +
						'</div>'
					).attr( 'data-id', r.id );
					if ( r.current ) { $row.addClass( 'is-current' ); }
					$row.find( '.fw-le-history__when' ).text( r.timeText || '' );
					$row.find( '.fw-le-history__who' ).text( r.name || '' );
					$body.append( $row );
				} );
			} );
		},

		/** Restore a past saved version into the editor (recorded on the undo stack;
		 *  Save to keep it). */
		restoreRevision: function ( id ) {
			if ( ! id ) { return; }
			var self = this;
			var l = cfg.l10n || {};
			this.ajax( cfg.actions.revisionGet, { id: id }, function ( resp ) {
				if ( ! ( resp && resp.success && resp.data && typeof resp.data.json === 'string' ) ) {
					notify( l.revisionError || 'Could not load this version.', 'error' );
					return;
				}
				var parsed;
				try { parsed = JSON.parse( resp.data.json ); } catch ( e ) { notify( l.revisionError || 'Could not load this version.', 'error' ); return; }
				if ( ! Array.isArray( parsed ) ) { return; }
				self.confirm( {
					title:       l.restoreRevTitle || 'Restore this version?',
					message:     l.restoreRevMsg || 'This replaces the current content with the selected version. You can undo (Ctrl+Z), or Save to keep it.',
					confirmText: l.restore || 'Restore'
				}, function () {
					self.recordHistory();          // so Ctrl+Z reverts the restore
					self.model = parsed;
					self.rebuildIndex();
					self.markDirty();
					self.refreshNavigator();
					if ( self.frameReady ) { self.renderPageToCanvas(); } else { self.pendingRender = true; }
					$( 'body' ).removeClass( 'fw-le-history-open' );
				} );
			} );
		},

		/** POST to admin-ajax for a builder-templates action. These handlers use
		 *  their own `_nonce` + `builder_type` (NOT the live-editor nonce), and
		 *  self-register on any admin-ajax request, so we can drive them directly. */
		tplAjax: function ( action, data, cb ) {
			$.post( cfg.ajaxUrl, $.extend( { action: action }, data ) )
				.done( cb )
				.fail( function ( xhr ) {
					window.console && console.error( '[fw-le-shell] tpl ajax error', action, xhr && xhr.status );
				} );
		},

		/** (Re)load the saved-templates list for all three types. */
		refreshTemplates: function () {
			var self = this, t = cfg.templates, l = cfg.l10n || {};
			var $body = this.$.tpl.find( '.fw-le-tpl__body' );
			$body.html( '<div class="fw-le-tpl__loading">' + ( l.templatesLoading || 'Loading templates…' ) + '</div>' );
			this.tplAjax( 'fw_builder_templates_render', {
				_nonce:       t.nonces.render,
				builder_type: t.builderType
			}, function ( json ) {
				if ( ! ( json && json.success && json.data && typeof json.data.html === 'string' ) ) {
					$body.html( '<div class="fw-le-tpl__error">' + ( l.templatesError || 'Could not load templates.' ) + '</div>' );
					window.console && console.error( '[fw-le-shell] templates render failed', json );
					return;
				}
				$body.html( json.data.html );
				self.decorateTemplates( $body );
			} );
		},

		/** Section/column accordions ship as "import-only" (their backend save is a
		 *  per-element control). In the live editor we add a Save button there that
		 *  captures the currently-selected section/column. */
		decorateTemplates: function ( $body ) {
			var l = cfg.l10n || {};
			// The render ships the first type expanded — sync the chevron state.
			$body.find( '.fw-builder-templates-type' ).each( function () {
				$( this ).toggleClass( 'is-open', ! $( this ).find( '> .fw-builder-templates-type-content' ).hasClass( 'fw-hidden' ) );
			} );
			[ [ 'section', l.saveSection || 'Save current section as Template' ],
			  [ 'column',  l.saveColumn  || 'Save current column as Template'  ] ].forEach( function ( pair ) {
				$body.find( '.fw-builder-templates-type-' + pair[ 0 ] + ' .save-template-wrapper' ).each( function () {
					if ( ! $( this ).find( 'a.save-template' ).length ) {
						$( '<a href="#" class="save-template button button-primary"></a> ' ).text( pair[ 1 ] ).prependTo( this );
					}
				} );
			} );
		},

		/** Bind every templates-panel interaction once (delegated on the body). */
		bindTemplatesPanel: function () {
			var self = this, t = cfg.templates;
			var $body = this.$.tpl.find( '.fw-le-tpl__body' );

			// Accordion: open the clicked type, collapse the others.
			$body.on( 'click', '.fw-builder-templates-type-title', function ( e ) {
				e.preventDefault();
				var $type    = $( this ).closest( '.fw-builder-templates-type' );
				var $content = $type.find( '> .fw-builder-templates-type-content' );
				var willOpen = $content.hasClass( 'fw-hidden' );
				$body.find( '.fw-builder-templates-type-content' ).addClass( 'fw-hidden' );
				$body.find( '.fw-builder-templates-type' ).removeClass( 'is-open' );
				if ( willOpen ) { $content.removeClass( 'fw-hidden' ); $type.addClass( 'is-open' ); }
			} );

			// Load a saved template → insert it into the page.
			$body.on( 'click', 'a[data-load-template]', function ( e ) {
				e.preventDefault();
				var type = tplTypeOf( $( this ) ), id = $( this ).attr( 'data-load-template' );
				if ( ! type ) { return; }
				self.tplAjax( 'fw_builder_templates_' + type + '_load', {
					_nonce: t.nonces[ type ], builder_type: t.builderType, template_id: id
				}, function ( json ) {
					if ( json && json.success && json.data && typeof json.data.json === 'string' ) {
						self.insertTemplate( type, json.data.json );
					} else {
						window.console && console.error( '[fw-le-shell] template load failed', json );
					}
				} );
			} );

			// Delete a saved template.
			$body.on( 'click', 'a[data-delete-template]', function ( e ) {
				e.preventDefault();
				var type = tplTypeOf( $( this ) ), id = $( this ).attr( 'data-delete-template' ), l = cfg.l10n || {};
				if ( ! type ) { return; }
				self.confirm( {
					title:       l.deleteTemplateTitle || 'Delete this template?',
					message:     l.deleteTemplateMsg || '',
					confirmText: 'Delete', danger: true
				}, function () {
					self.tplAjax( 'fw_builder_templates_' + type + '_delete', {
						_nonce: t.nonces[ type ], builder_type: t.builderType, template_id: id
					}, function ( json ) {
						if ( json && json.success ) { self.refreshTemplates(); }
						else { window.console && console.error( '[fw-le-shell] template delete failed', json ); }
					} );
				} );
			} );

			// Export a saved template → download the JSON envelope.
			$body.on( 'click', 'a[data-export-template]', function ( e ) {
				e.preventDefault();
				var type = tplTypeOf( $( this ) ), id = $( this ).attr( 'data-export-template' );
				if ( ! type ) { return; }
				self.tplAjax( 'fw_builder_templates_' + type + '_export', {
					_nonce: t.nonces[ type ], builder_type: t.builderType, template_id: id
				}, function ( json ) {
					if ( ! ( json && json.success && json.data && json.data.content ) ) {
						window.console && console.error( '[fw-le-shell] template export failed', json ); return;
					}
					var blob = new Blob( [ JSON.stringify( json.data.content, null, 2 ) ], { type: 'application/json' } );
					var url  = URL.createObjectURL( blob );
					var a    = document.createElement( 'a' );
					a.href = url; a.download = json.data.filename || 'template.json';
					document.body.appendChild( a ); a.click(); document.body.removeChild( a );
					window.setTimeout( function () { URL.revokeObjectURL( url ); }, 1000 );
				} );
			} );

			// Import: the link opens the hidden file input next to it.
			$body.on( 'click', 'a.import-template', function ( e ) {
				e.preventDefault();
				var $input = $( this ).closest( '.save-template-wrapper' ).find( 'input.template-import-file' );
				$input.val( '' ); $input.trigger( 'click' );
			} );
			$body.on( 'change', 'input.template-import-file', function () {
				var file = this.files && this.files[ 0 ];
				if ( ! file ) { return; }
				var type = tplTypeOf( $( this ) );
				if ( ! type ) { return; }
				var fd = new FormData();
				fd.append( 'action', 'fw_builder_templates_' + type + '_import' );
				fd.append( '_nonce', t.nonces[ type ] );
				fd.append( 'builder_type', t.builderType );
				fd.append( 'template_file', file );
				$.ajax( { type: 'post', dataType: 'json', url: cfg.ajaxUrl, data: fd, processData: false, contentType: false } )
					.done( function ( json ) {
						if ( json && json.success ) { self.refreshTemplates(); }
						else {
							notify( ( json && json.data && json.data.message ) || ( cfg.l10n && cfg.l10n.importFailed ) || 'Failed to import template', 'error' );
						}
					} )
					.fail( function () { notify( ( cfg.l10n && cfg.l10n.importFailed ) || 'Failed to import template', 'error' ); } );
			} );

			// Save the page / current section / current column as a template.
			$body.on( 'click', 'a.save-template', function ( e ) {
				e.preventDefault();
				var type = tplTypeOf( $( this ) );
				if ( type ) { self.saveTemplate( type ); }
			} );
		},

		/** Walk up from the current selection to the enclosing section (or null). */
		currentSectionNode: function () {
			var cur = this.selectedId, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				var n = this.index[ cur ].node;
				if ( n && /section$/.test( n.type || '' ) ) { return n; }
				cur = this.index[ cur ].parentId;
			}
			return null;
		},

		/** Walk up from the current selection to the enclosing column (or null). */
		currentColumnNode: function () {
			var cur = this.selectedId, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				var n = this.index[ cur ].node;
				if ( n && n.type === 'column' ) { return n; }
				cur = this.index[ cur ].parentId;
			}
			return null;
		},

		/** Prompt for a template name (reusing fw.OptionsModal, like the backend),
		 *  then cb(name). Falls back to window.prompt if the runtime is missing. */
		promptTemplateName: function ( cb ) {
			this.whenRuntimeReady( function ( ok ) {
				var l = cfg.l10n || {};
				if ( ! ok ) {
					var name = window.prompt( l.templateName || 'Template Name', '' );
					if ( name !== null ) { cb( name ); }
					return;
				}
				var modal = new fw.OptionsModal( {
					title:   l.saveTemplateTitle || 'Save Template',
					options: [ { 'template_name': { 'type': 'text', 'label': l.templateName || 'Template Name' } } ],
					values:  {}
				} );
				modal.on( 'change:values', function ( m, values ) { cb( ( values && values.template_name ) || '' ); } );
				modal.open();
			} );
		},

		/** Save the appropriate JSON for `type` as a new template. */
		saveTemplate: function ( type ) {
			var self = this, l = cfg.l10n || {};
			var jsonKey, jsonVal;

			if ( type === 'full' ) {
				jsonKey = 'builder_json'; jsonVal = JSON.stringify( this.model );
			} else if ( type === 'section' ) {
				var sec = this.currentSectionNode();
				if ( ! sec ) { notify( l.noSectionSelected || 'Select a section first.', 'warning' ); return; }
				jsonKey = 'section_json'; jsonVal = JSON.stringify( sec );
			} else if ( type === 'column' ) {
				var col = this.currentColumnNode();
				if ( ! col ) { notify( l.noColumnSelected || 'Select a column first.', 'warning' ); return; }
				jsonKey = 'column_json'; jsonVal = JSON.stringify( col );
			} else { return; }

			this.promptTemplateName( function ( name ) {
				var data = { _nonce: cfg.templates.nonces[ type ], builder_type: cfg.templates.builderType, template_name: name };
				data[ jsonKey ] = jsonVal;
				self.tplAjax( 'fw_builder_templates_' + type + '_save', data, function ( json ) {
					if ( json && json.success ) { self.refreshTemplates(); }
					else { window.console && console.error( '[fw-le-shell] template save failed', json ); }
				} );
			} );
		},

		/** Parse a loaded template's JSON and insert it for its granularity. */
		insertTemplate: function ( type, jsonStr ) {
			var parsed;
			try { parsed = JSON.parse( jsonStr ); }
			catch ( e ) { window.console && console.error( '[fw-le-shell] bad template json', e ); return; }
			if ( type === 'full' ) { this.insertFullTemplate( parsed ); }
			else if ( type === 'section' ) { this.insertSectionTemplate( parsed ); }
			else if ( type === 'column' ) { this.insertColumnTemplate( parsed ); }
		},

		/** Full template → replace the entire page (confirmed; undoable). */
		insertFullTemplate: function ( items ) {
			if ( ! Array.isArray( items ) ) { items = items ? [ items ] : []; }
			var self = this, l = cfg.l10n || {};
			this.confirm( {
				title:       l.replacePageTitle || 'Replace page with this template?',
				message:     l.replacePageMsg || '',
				confirmText: l.replacePageOk || 'Replace',
				danger:      true
			}, function () {
				self.recordHistory();
				// Fresh ids so the inserted tree can never collide with cached output.
				self.model = items.map( function ( it ) { return self.cloneWithNewIds( it ); } );
				self.rebuildIndex();
				self.markDirty();
				self.refreshNavigator();
				self.renderPageToCanvas();
				$( 'body' ).removeClass( 'fw-le-tpl-open' );
			} );
		},

		/** Section template → append a new section to the page. */
		insertSectionTemplate: function ( item ) {
			if ( ! item || typeof item !== 'object' ) { return; }
			var self = this;
			var node = this.cloneWithNewIds( item );
			var id   = ( node.atts && node.atts.unique_id ) || node.unique_id;
			var prevLast = this.model.length ? this.model[ this.model.length - 1 ] : null;
			var afterId  = prevLast ? ( ( prevLast.atts && prevLast.atts.unique_id ) || prevLast.unique_id ) : null;

			this.recordHistory();
			this.model.push( node );
			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();
			this.ajax( cfg.actions.renderItem, { item: JSON.stringify( node ) }, function ( r ) {
				if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
					self.toFrame( 'insert-section', { html: r.data.html, id: id, afterId: afterId } );
				} else {
					window.console && console.error( '[fw-le-shell] section template render failed', r );
				}
			} );
			$( 'body' ).removeClass( 'fw-le-tpl-open' );
		},

		/** Column template → add the column to the current (or last) section. */
		insertColumnTemplate: function ( item ) {
			if ( ! item || typeof item !== 'object' ) { return; }
			var self = this;
			var section = this.currentSectionNode() || ( this.model.length ? this.model[ this.model.length - 1 ] : null );
			if ( ! section || ! isContainer( section ) ) {
				notify( ( cfg.l10n && cfg.l10n.noSectionTarget ) || 'Add or select a section first.', 'warning' ); return;
			}
			var sectionId = ( section.atts && section.atts.unique_id ) || section.unique_id;
			var col       = this.cloneWithNewIds( item );
			var newColId  = ( col.atts && col.atts.unique_id ) || col.unique_id;

			this.recordHistory();
			columnArrayOf( section ).push( col );
			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();
			this.ajax( cfg.actions.renderItem, { item: JSON.stringify( section ) }, function ( r ) {
				if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
					self.toFrame( 'replace', { id: sectionId, html: r.data.html, selectId: newColId } );
				} else {
					window.console && console.error( '[fw-le-shell] column template render failed', r );
				}
			} );
			$( 'body' ).removeClass( 'fw-le-tpl-open' );
		},

		/** Save a specific in-canvas item (section or column) as a template — the
		 *  in-canvas "Save as Template" control. Only sections + columns qualify. */
		saveItemAsTemplate: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var t = cfg.templates;
			if ( ! ( t && t.enabled ) ) {
				notify( ( cfg.l10n && cfg.l10n.templatesError ) || 'Templates are unavailable.', 'warning' ); return;
			}
			var type = /section$/.test( node.type || '' ) ? 'section'
				: ( node.type === 'column' ? 'column' : '' );
			if ( ! type ) { return; }

			var self = this;
			this.promptTemplateName( function ( name ) {
				var data = { _nonce: t.nonces[ type ], builder_type: t.builderType, template_name: name };
				data[ type + '_json' ] = JSON.stringify( node );
				self.tplAjax( 'fw_builder_templates_' + type + '_save', data, function ( json ) {
					if ( json && json.success ) {
						if ( $( 'body' ).hasClass( 'fw-le-tpl-open' ) ) { self.refreshTemplates(); }
					} else {
						window.console && console.error( '[fw-le-shell] save item template failed', json );
					}
				} );
			} );
		},

		/** Persist an item's per-device visibility via the standard `responsive_hide`
		 *  option ("Hide on" checkboxes). The frame toggled its dim + eye for the
		 *  previewed device optimistically; here we set/clear that device's hide key
		 *  in the model (which the save regenerates into the shortcode, where the
		 *  existing responsive-hide CSS honours it) and re-sync the frame so the
		 *  Advanced tab, undo/redo and save all stay consistent. */
		setItemHidden: function ( payload ) {
			payload = payload || {};
			var node = this.nodeOf( payload.id );
			if ( ! node ) { return; }
			var cls = DEVICE_HIDE[ payload.device ] || DEVICE_HIDE.desktop;
			if ( ! node.atts ) { node.atts = {}; }
			// responsive_hide is a checkboxes value: a MAP of { 'hide-xs': true, … }.
			// Its empty default arrives as a JS array ([]), and writing a string key
			// to an array is silently dropped on JSON.stringify — so only reuse it
			// when it's a real (non-array) object, else start a fresh map.
			var rh = ( node.atts.responsive_hide && ! Array.isArray( node.atts.responsive_hide )
				&& typeof node.atts.responsive_hide === 'object' )
				? node.atts.responsive_hide : {};
			var want = !! payload.hidden;
			if ( want === !! rh[ cls ] ) { return; }
			this.recordHistory();
			if ( want ) { rh[ cls ] = true; }
			else { delete rh[ cls ]; }
			node.atts.responsive_hide = rh;
			this.markDirty();
			this.syncFrameModel();
		},

		/* ---- copy / paste ---------------------------------------------- */

		/** Copy an item to the shared clipboard (localStorage), so it can be pasted
		 *  here, on another page, or in the backend builder (same key + shape). */
		copyItem: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			try {
				window.localStorage.setItem( CLIPBOARD_KEY, JSON.stringify( {
					v: 1,
					item: JSON.parse( JSON.stringify( node ) )
				} ) );
				this.setStatus( 'ready', ( cfg.l10n && cfg.l10n.copied ) || 'Copied' );
				this.refreshPasteState();
			} catch ( e ) {
				window.console && console.error( '[fw-le-shell] copy failed', e );
			}
		},

		/** Read the shared clipboard item (or null). */
		readClipboard: function () {
			try {
				var raw = window.localStorage.getItem( CLIPBOARD_KEY );
				if ( ! raw ) { return null; }
				var data = JSON.parse( raw );
				return ( data && data.item && typeof data.item === 'object' ) ? data.item : null;
			} catch ( e ) { return null; }
		},

		/** Tell the frame whether the clipboard holds something pasteable. */
		refreshPasteState: function () {
			this.toFrame( 'paste-state', { has: !! this.readClipboard() } );
		},

		/** Resolve where a clipboard item of `kind` should land relative to the
		 *  current selection. Returns { siblings, index, parentId } or null. */
		resolvePasteTarget: function ( selectedId, kind ) {
			var entry = selectedId && this.index[ selectedId ];

			if ( kind === 'section' ) {
				// Sections live at the page root; drop after the selected section's
				// top-level ancestor (or at the end).
				var top = selectedId, guard = 0;
				while ( top && this.index[ top ] && this.index[ top ].parentId && guard++ < 30 ) {
					top = this.index[ top ].parentId;
				}
				var ti = top ? indexOfId( this.model, top ) : -1;
				return { siblings: this.model, index: ti >= 0 ? ti + 1 : this.model.length, parentId: null };
			}

			if ( kind === 'column' ) {
				var section = this.sectionAncestorOf( selectedId )
					|| ( this.model.length ? this.model[ this.model.length - 1 ] : null );
				if ( ! section || ! isContainer( section ) ) { return null; }
				var cols = columnArrayOf( section );
				var sectionId = ( section.atts && section.atts.unique_id ) || section.unique_id;
				var idx = cols.length;
				if ( entry && entry.node.type === 'column' && cols.indexOf( entry.node ) !== -1 ) {
					idx = cols.indexOf( entry.node ) + 1;
				}
				return { siblings: cols, index: idx, parentId: sectionId };
			}

			// element
			var column = this.columnAncestorOf( selectedId );
			if ( ! column ) { return null; }
			if ( ! column._items ) { column._items = []; }
			var columnId = ( column.atts && column.atts.unique_id ) || column.unique_id;
			var ei = column._items.length;
			if ( entry && entry.siblings === column._items ) {
				var p = column._items.indexOf( entry.node );
				if ( p >= 0 ) { ei = p + 1; }
			}
			return { siblings: column._items, index: ei, parentId: columnId };
		},

		/** Walk up from an id to the enclosing section node (or null). */
		sectionAncestorOf: function ( id ) {
			var cur = id, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				var n = this.index[ cur ].node;
				if ( n && /section$/.test( n.type || '' ) ) { return n; }
				cur = this.index[ cur ].parentId;
			}
			return null;
		},

		/** Walk up from an id to the enclosing column node (or null). */
		columnAncestorOf: function ( id ) {
			var cur = id, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				var n = this.index[ cur ].node;
				if ( n && n.type === 'column' ) { return n; }
				cur = this.index[ cur ].parentId;
			}
			return null;
		},

		/** Paste a fresh-id copy of the clipboard item relative to the selection. */
		pasteItem: function ( selectedId ) {
			var item = this.readClipboard();
			if ( ! item ) {
				notify( ( cfg.l10n && cfg.l10n.clipboardEmpty ) || 'Nothing to paste — copy an element first.', 'warning' );
				return;
			}
			var kind = kindOf( item );
			var target = this.resolvePasteTarget( selectedId, kind );
			if ( ! target ) {
				notify( kind === 'element'
					? ( ( cfg.l10n && cfg.l10n.pasteNeedColumn ) || 'Select a column or element to paste into.' )
					: ( ( cfg.l10n && cfg.l10n.pasteNeedSection ) || 'Add or select a section first.' ), 'warning' );
				return;
			}

			var self = this;
			var node = this.cloneWithNewIds( item );
			var id   = ( node.atts && node.atts.unique_id ) || node.unique_id;

			this.recordHistory();
			target.siblings.splice( target.index, 0, node );
			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();

			if ( kind === 'section' ) {
				var prev = target.index > 0 ? target.siblings[ target.index - 1 ] : null;
				var afterId = prev ? ( ( prev.atts && prev.atts.unique_id ) || prev.unique_id ) : null;
				this.ajax( cfg.actions.renderItem, { item: JSON.stringify( node ) }, function ( r ) {
					if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
						self.toFrame( 'insert-section', { html: r.data.html, id: id, afterId: afterId } );
					}
				} );
			} else if ( kind === 'column' ) {
				// Re-render the whole section so the column grid recalculates.
				var section = this.nodeOf( target.parentId );
				this.ajax( cfg.actions.renderItem, { item: JSON.stringify( section ) }, function ( r ) {
					if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
						self.toFrame( 'replace', { id: target.parentId, html: r.data.html, selectId: id } );
					}
				} );
			} else {
				var nextSib = target.siblings[ target.index + 1 ];
				var beforeId = nextSib ? ( ( nextSib.atts && nextSib.atts.unique_id ) || nextSib.unique_id ) : null;
				this.ajax( cfg.actions.renderItem, { item: JSON.stringify( node ) }, function ( r ) {
					if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
						self.toFrame( 'insert-element', { html: r.data.html, targetParentId: target.parentId, beforeId: beforeId, id: id } );
					}
				} );
			}
		},

		/* ---- copy / paste SETTINGS (styling, not content) -------------- */

		readSettingsClipboard: function () {
			try {
				var raw = window.localStorage.getItem( SETTINGS_KEY );
				if ( ! raw ) { return null; }
				var data = JSON.parse( raw );
				return ( data && data.settings && typeof data.settings === 'object' ) ? data : null;
			} catch ( e ) { return null; }
		},

		refreshSettingsPasteState: function () {
			this.toFrame( 'settings-paste-state', { has: !! this.readSettingsClipboard() } );
		},

		/** Copy an element's settings — every att EXCEPT its content (text /
		 *  textarea / wp-editor values) and unique_id — to the settings clipboard. */
		copySettings: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var self = this, tag = tagFor( node );
			this.fetchOptions( tag, function ( options ) {
				var types = optionLeafTypes( options );
				var settings = {};
				var atts = node.atts || {};
				Object.keys( atts ).forEach( function ( k ) {
					if ( k === 'unique_id' ) { return; }
					if ( CONTENT_TYPES[ types[ k ] ] ) { return; } // skip content fields
					settings[ k ] = atts[ k ];
				} );
				try {
					window.localStorage.setItem( SETTINGS_KEY, JSON.stringify( {
						v: 1, tag: tag, settings: JSON.parse( JSON.stringify( settings ) )
					} ) );
					self.setStatus( 'ready', ( cfg.l10n && cfg.l10n.settingsCopied ) || 'Settings copied' );
					self.refreshSettingsPasteState();
				} catch ( e ) {
					window.console && console.error( '[fw-le-shell] copy settings failed', e );
				}
			} );
		},

		/** Apply copied settings onto an element — only the option keys it actually
		 *  has, never content fields — keeping its own text/content. */
		pasteSettings: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var clip = this.readSettingsClipboard();
			if ( ! clip ) {
				notify( ( cfg.l10n && cfg.l10n.noSettings ) || 'No settings copied yet — use "Copy Settings" first.', 'warning' );
				return;
			}
			var self = this, tag = tagFor( node );
			this.fetchOptions( tag, function ( options ) {
				var types = optionLeafTypes( options );
				self.recordHistory();
				if ( ! node.atts ) { node.atts = {}; }
				var applied = 0;
				Object.keys( clip.settings ).forEach( function ( k ) {
					if ( ! ( k in types ) ) { return; }          // target doesn't have this option
					if ( CONTENT_TYPES[ types[ k ] ] ) { return; } // never paste content
					node.atts[ k ] = clip.settings[ k ];
					applied++;
				} );
				if ( ! applied ) {
					notify( ( cfg.l10n && cfg.l10n.noSettingsApplied ) || 'None of the copied settings apply to this element.', 'warning' );
					return;
				}
				self.markDirty();
				self.syncFrameModel();
				self.renderItem( id );
			} );
		},

		/* ---- pointer-capture drag from the panel ----------------------- */

		startPanelDrag: function ( info, e ) {
			e.preventDefault();
			var self = this;
			var captureEl = e.target.closest ? ( e.target.closest( '.fw-le-tile' ) || e.target ) : e.target;

			this.panelDrag = {
				tag: info.tag, title: info.title, pointerId: e.pointerId,
				el: captureEl, startX: e.clientX, startY: e.clientY,
				started: false, overFrame: false
			};
			try { captureEl.setPointerCapture( e.pointerId ); } catch ( err ) {}

			this.panelDrag.move = function ( ev ) { self.onPanelMove( ev ); };
			this.panelDrag.up   = function ( ev ) { self.onPanelUp( ev ); };
			captureEl.addEventListener( 'pointermove', this.panelDrag.move, true );
			captureEl.addEventListener( 'pointerup', this.panelDrag.up, true );
			captureEl.addEventListener( 'pointercancel', this.panelDrag.up, true );
			this.log( 'panel drag start', info.tag );
		},

		onPanelMove: function ( e ) {
			var pd = this.panelDrag;
			if ( ! pd ) { return; }
			if ( ! pd.started ) {
				if ( Math.abs( e.clientX - pd.startX ) + Math.abs( e.clientY - pd.startY ) < 4 ) { return; }
				pd.started = true;
				this.$.ghost = $( '<div class="fw-le-drag-ghost" />' ).text( pd.title ).appendTo( 'body' );
				$( 'body' ).addClass( 'fw-le-adding' );
				this.log( 'panel drag began' );
			}
			this.positionGhost( e.clientX, e.clientY );

			var r = this.$.frame[ 0 ].getBoundingClientRect();
			var inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
			if ( inside ) {
				pd.overFrame = true;
				this.toFrame( 'add-dragover', { x: e.clientX - r.left, y: e.clientY - r.top, tag: pd.tag } );
			} else if ( pd.overFrame ) {
				pd.overFrame = false;
				this.toFrame( 'add-dragend', {} );
			}
		},

		onPanelUp: function ( e ) {
			var pd = this.panelDrag;
			if ( ! pd ) { return; }
			var el = pd.el;
			el.removeEventListener( 'pointermove', pd.move, true );
			el.removeEventListener( 'pointerup', pd.up, true );
			el.removeEventListener( 'pointercancel', pd.up, true );
			try { el.releasePointerCapture( pd.pointerId ); } catch ( err ) {}

			if ( this.$.ghost ) { this.$.ghost.remove(); this.$.ghost = null; }
			$( 'body' ).removeClass( 'fw-le-adding' );
			this.panelDrag = null;

			var r = this.$.frame[ 0 ].getBoundingClientRect();
			var inside = pd.started && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
			this.log( 'panel drag end', { inside: inside, overFrame: pd.overFrame } );
			if ( inside ) {
				this.toFrame( 'add-drop', { x: e.clientX - r.left, y: e.clientY - r.top, tag: pd.tag } );
			} else {
				this.toFrame( 'add-dragend', {} );
			}
		},

		positionGhost: function ( x, y ) {
			if ( this.$.ghost ) { this.$.ghost.css( { left: ( x + 14 ) + 'px', top: ( y + 14 ) + 'px' } ); }
		},

		/** Double-click an image → open the WP media library, swap the picked image
		 *  into the element's `image` upload value, and re-render it. Mirrors the
		 *  inline text-edit flow for direct, in-place image editing. */
		openImagePicker: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			if ( typeof wp === 'undefined' || ! wp.media ) {
				notify( 'The media library could not load. Please check the browser console.', 'error' );
				return;
			}

			var self    = this;
			var current = node.atts && node.atts.image;

			var frame = wp.media( {
				title:    ( cfg.l10n && cfg.l10n.selectImage ) || 'Select Image',
				button:   { text: ( cfg.l10n && cfg.l10n.useImage ) || 'Use this image' },
				library:  { type: 'image' },
				multiple: false
			} );

			// Preselect the current image in the library.
			frame.on( 'open', function () {
				if ( ! ( current && current.attachment_id ) ) { return; }
				var selection = frame.state().get( 'selection' );
				var attachment = wp.media.attachment( current.attachment_id );
				attachment.fetch();
				selection.add( attachment ? [ attachment ] : [] );
			} );

			frame.on( 'select', function () {
				var att = frame.state().get( 'selection' ).first();
				att = att ? att.toJSON() : null;
				if ( ! att || ! att.id ) { return; }

				self.recordHistory();
				if ( ! node.atts ) { node.atts = {}; }
				node.atts.image = {
					attachment_id: att.id,
					// Store protocol-relative, matching the upload option type.
					url: ( att.url || '' ).replace( /^https?:\/\//i, '//' )
				};
				self.markDirty();
				self.renderItem( id );
			} );

			frame.open();
		},

		/** Inline text edit committed (double-click). Store the HTML in the model;
		 *  the canvas already shows it, so no re-render is needed. */
		updateText: function ( payload ) {
			payload = payload || {};
			var node = this.nodeOf( payload.id );
			if ( ! node ) { return; }
			if ( ! node.atts ) { node.atts = {}; }
			// Which att the inline edit targets — 'text' for the text-block, or the
			// specific Special Heading line ('overline' / 'title' / 'subtitle').
			var key = payload.att || 'text';
			if ( node.atts[ key ] === payload.text ) { return; } // no change
			this.recordHistory();
			node.atts[ key ] = payload.text;
			this.markDirty();
		},

		/** Column resized on the canvas (drag the 12-col grid handle). The frame
		 *  already updated the DOM classes; mirror the new width(s) into the model
		 *  (`width` is a top-level key on a column item) so the change persists. */
		resizeColumn: function ( payload ) {
			payload = payload || {};
			var node = this.nodeOf( payload.id );
			if ( ! node || ! payload.width ) { return; }
			this.recordHistory();
			node.width = payload.width;

			if ( payload.siblingId && payload.siblingWidth ) {
				var sib = this.nodeOf( payload.siblingId );
				if ( sib ) { sib.width = payload.siblingWidth; }
			}
			this.markDirty();
		},

		/* ---- styled confirm dialog ------------------------------------- */

		/** A lightweight, framework-styled confirm modal. cb runs on confirm. */
		confirm: function ( opts, cb ) {
			opts = opts || {};
			if ( ! this.$.confirm ) {
				this.$.confirm = $(
					'<div class="fw-le-confirm-backdrop" style="display:none">' +
						'<div class="fw-le-confirm" role="dialog" aria-modal="true">' +
							'<div class="fw-le-confirm__title"></div>' +
							'<div class="fw-le-confirm__msg"></div>' +
							'<div class="fw-le-confirm__actions">' +
								'<button type="button" class="fw-le-confirm__btn fw-le-confirm__btn--cancel"></button>' +
								'<button type="button" class="fw-le-confirm__btn fw-le-confirm__btn--ok"></button>' +
							'</div>' +
						'</div>' +
					'</div>'
				).appendTo( 'body' );
			}

			var $c   = this.$.confirm;
			var $ok  = $c.find( '.fw-le-confirm__btn--ok' );
			var $no  = $c.find( '.fw-le-confirm__btn--cancel' );

			$c.find( '.fw-le-confirm__title' ).text( opts.title || 'Are you sure?' );
			$c.find( '.fw-le-confirm__msg' ).text( opts.message || '' );
			$no.text( opts.cancelText || 'Cancel' );
			$ok.text( opts.confirmText || 'Confirm' ).toggleClass( 'fw-le-confirm__btn--danger', !! opts.danger );

			function close( cancelled ) {
				$c.hide();
				$ok.off( 'click' ); $no.off( 'click' ); $c.off( 'click' );
				if ( cancelled && opts.onCancel ) { opts.onCancel(); }
			}
			$ok.on( 'click', function () { close( false ); if ( cb ) { cb(); } } );
			$no.on( 'click', function () { close( true ); } );
			$c.on( 'click', function ( e ) { if ( e.target === $c[ 0 ] ) { close( true ); } } );

			$c.css( 'display', 'flex' );
			$ok.trigger( 'focus' );
		},

		confirmDelete: function ( payload ) {
			payload = payload || {};
			if ( ! payload.id ) { return; }
			var self  = this;
			var label = payload.label || 'item';
			this.confirm( {
				title:       'Delete ' + label + '?',
				message:     'This removes it from the page. You can Exit without saving to undo.',
				confirmText: 'Delete',
				danger:      true
			}, function () { self.deleteItem( payload.id ); } );
		},

		/* ---- structural ops (Phase A: duplicate / delete) -------------- */

		/** Push the current model to the frame so its selection index stays in sync. */
		syncFrameModel: function () {
			this.toFrame( 'sync-model', { model: this.model } );
		},

		/** Deep-clone a node, regenerating unique_id on it and every descendant. */
		cloneWithNewIds: function ( node ) {
			var clone = JSON.parse( JSON.stringify( node ) );
			( function regen( n ) {
				var nid = generateUid();
				if ( n.atts && typeof n.atts === 'object' ) { n.atts.unique_id = nid; }
				if ( Object.prototype.hasOwnProperty.call( n, 'unique_id' ) ) { n.unique_id = nid; }
				if ( n._items && n._items.length ) {
					for ( var i = 0; i < n._items.length; i++ ) { regen( n._items[ i ] ); }
				}
			} )( clone );
			return clone;
		},

		duplicateItem: function ( id ) {
			var entry = id && this.index[ id ];
			if ( ! entry ) { this.log( 'duplicate: unknown id', id ); return; }

			var siblings = entry.siblings;
			var pos = siblings.indexOf( entry.node );
			if ( pos < 0 ) { return; }

			var clone   = this.cloneWithNewIds( entry.node );
			var cloneId = ( clone.atts && clone.atts.unique_id ) || clone.unique_id;
			this.recordHistory();
			siblings.splice( pos + 1, 0, clone );

			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();

			var self = this;
			this.ajax( cfg.actions.renderItem, { item: JSON.stringify( clone ) }, function ( resp ) {
				if ( resp && resp.success && resp.data && typeof resp.data.html === 'string' ) {
					self.toFrame( 'insert-after', { afterId: id, id: cloneId, html: resp.data.html } );
				} else {
					window.console && console.error( '[fw-le-shell] duplicate render failed', resp );
				}
			} );
		},

		deleteItem: function ( id ) {
			var entry = id && this.index[ id ];
			if ( ! entry ) { this.log( 'delete: unknown id', id ); return; }

			var pos = entry.siblings.indexOf( entry.node );
			if ( pos < 0 ) { return; }
			this.recordHistory();
			entry.siblings.splice( pos, 1 );

			this.rebuildIndex();
			this.markDirty();
			this.syncFrameModel();
			this.refreshNavigator();
			this.toFrame( 'remove', { id: id } );
		},

		/** Move an item within OR across containers (Phase B/C). The frame already
		 *  moved the DOM node; here we mirror the move in the model. payload:
		 *  { id, targetParentId (the new parent item id, or null = page root),
		 *    beforeId (sibling it now sits before, or null = end) }. */
		moveItem: function ( payload ) {
			payload = payload || {};
			var entry = payload.id && this.index[ payload.id ];
			if ( ! entry ) { return; }

			var node        = entry.node;
			var oldSiblings = entry.siblings;
			var from        = oldSiblings.indexOf( node );
			if ( from < 0 ) { return; }

			// Resolve the destination array (the new parent's _items, or the root).
			var targetParent = payload.targetParentId ? this.index[ payload.targetParentId ] : null;
			var targetSiblings;
			if ( payload.targetParentId ) {
				if ( ! targetParent ) { this.log( 'move: unknown target parent', payload.targetParentId ); return; }
				// A column dropped into a section lands in that section's column
				// array (which also handles a section that wraps columns in a row).
				if ( node.type === 'column' && /section$/.test( targetParent.node.type || '' ) ) {
					targetSiblings = columnArrayOf( targetParent.node );
				} else {
					// Column-into-column (nesting) and element-into-column both land
					// in the parent's _items. The items-corrector synthesizes the
					// inner row for nested columns when the canvas re-renders below.
					if ( ! targetParent.node._items ) { targetParent.node._items = []; }
					targetSiblings = targetParent.node._items;
				}
			} else {
				targetSiblings = this.model;
			}

			var isNestColumn = !! ( payload.nested ||
				( node.type === 'column' && targetParent && targetParent.node && targetParent.node.type === 'column' ) );

			if ( window.fwNestedColDebug !== false && window.console ) {
				console.debug( '[nested-col][live] shell.moveItem id=' + payload.id +
					' type=' + node.type + ' -> parent=' +
					( targetParent ? targetParent.node.type : 'root' ) + ' nestColumn=' + isNestColumn );
			}

			var sameContainer = ( targetSiblings === oldSiblings );

			var insertAt;
			if ( payload.beforeId && this.index[ payload.beforeId ] ) {
				insertAt = targetSiblings.indexOf( this.index[ payload.beforeId ].node );
				if ( insertAt < 0 ) { insertAt = targetSiblings.length; }
			} else {
				insertAt = targetSiblings.length;
			}

			var snap = this.snapshot(); // pre-mutation, committed only on a real move
			oldSiblings.splice( from, 1 );
			if ( sameContainer && insertAt > from ) { insertAt--; }
			if ( sameContainer && insertAt === from ) {
				oldSiblings.splice( from, 0, node ); // back where it was → no change
				return;
			}

			this.recordHistory( snap );
			targetSiblings.splice( insertAt, 0, node );

			this.rebuildIndex();
			this.markDirty();

			// Nesting a column into a column needs the inner row that only the
			// items-corrector produces (server-side). The frame couldn't pre-place
			// the DOM into a not-yet-existing row, so re-render the whole canvas from
			// the corrected model instead of the usual in-place DOM move.
			if ( isNestColumn ) {
				this.renderPageToCanvas();
			} else {
				this.syncFrameModel();
			}
		},

		onFrameReady: function () {
			// Idempotent: the frame re-announces until it receives `init`, so we
			// may get several. Always (re)send the model; only flip state once.
			if ( ! this.frameReady ) {
				this.frameReady = true;
				this.log( 'frame ready' );
				this.setStatus( 'ready', ( cfg.l10n && cfg.l10n.ready ) || 'Ready' );
			}
			this.toFrame( 'init', { model: this.model } );
			this.toFrame( 'set-device', { device: this.device || 'desktop' } );
			this.refreshPasteState();
			this.refreshSettingsPasteState();
			// If the AI Assistant extension is active, reveal the frame's per-element
			// "Ask AI" button (its panel sets window.upwAiAssistant when it mounts).
			this.announceAiToFrame();
			// A restore that happened before the frame was ready: render it now.
			if ( this.pendingRender ) { this.pendingRender = false; this.renderPageToCanvas(); }
			// Back from Preview: the editing canvas reloaded with the SAVED page, so put the unsaved
			// model back into it.
			if ( this.returningFromPreview ) {
				this.returningFromPreview = false;
				if ( this.dirty ) { this.renderPageToCanvas(); }
				// Back from Play: select the element that was played again (after the re-render lands).
				if ( this.lastPlayId ) {
					var again = this.lastPlayId, me = this;
					this.lastPlayId = null;
					window.setTimeout( function () { me.toFrame( 'select-item', { id: again } ); }, this.dirty ? 2500 : 300 );
				}
			}
		},

		/** Tell the frame whether the AI Assistant is available, so it can show/hide
		 *  the per-element "Ask AI" button. The panel mounts window.upwAiAssistant
		 *  when the extension is active — which can lag the frame-ready event, so poll
		 *  briefly and post once it appears. */
		announceAiToFrame: function () {
			var self = this;
			var have = function () {
				return !! ( window.upwAiAssistant && typeof window.upwAiAssistant.openForElement === 'function' );
			};
			if ( have() ) { this.toFrame( 'ai-ready', {} ); return; }
			if ( this._aiPolling ) { return; }
			this._aiPolling = true;
			var tries = 0;
			( function wait() {
				if ( have() ) { self._aiPolling = false; self.toFrame( 'ai-ready', {} ); return; }
				if ( tries++ < 40 ) { window.setTimeout( wait, 200 ); }
				else { self._aiPolling = false; }
			}() );
		},

		/** Open the AI Assistant panel focused on ONE element: it is pre-attached as
		 *  context so "rewrite this", "make this a pill", etc. target exactly this
		 *  item. Falls back to the plain panel (or a notice) on an older/absent AI
		 *  Assistant. Also selects the item so the canvas + tree reflect the target. */
		/** Freeform (7h): store boxes the canvas set by dragging / nudging / layering, as ONE undo step.
		 *  The canvas already shows them, so nothing is re-rendered. */
		setFreeBoxes: function ( items ) {
			var self = this, todo = [];
			( items || [] ).forEach( function ( it ) {
				var node = it && self.nodeOf( it.id );
				var b = it && it.box;
				if ( node && b && isFinite( b.x ) && isFinite( b.y ) ) { todo.push( [ node, b ] ); }
			} );
			if ( ! todo.length ) { return; }
			this.recordHistory();
			todo.forEach( function ( t ) {
				if ( ! t[ 0 ].atts || Array.isArray( t[ 0 ].atts ) ) { t[ 0 ].atts = {}; }
				t[ 0 ].atts.free_box = JSON.stringify( { x: +t[ 1 ].x, y: Math.round( +t[ 1 ].y ), w: +t[ 1 ].w || 0, z: Math.max( 0, Math.round( +t[ 1 ].z || 1 ) ) } );
			} );
			this.markDirty();
		},

		/* AI for layout (7e). The AI proposes; each proposal is rendered into the canvas in place of the
		 * section WITHOUT touching the model or the history, so nothing is kept until Keep. Keep = one
		 * undo step; Cancel (or Esc) puts the original back. */
		aiLayout: function ( id, kind ) {
			var api = window.upwAiAssistant, self = this;
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			if ( ! api || typeof api.proposeLayout !== 'function' ) {
				notify( 'Update the AI Assistant extension to use AI layout proposals.', 'error' );
				return;
			}
			if ( this._aiLay ) { this.aiLayoutClose( false ); }
			kind = kind === 'variations' ? 'variations' : 'responsive';
			var info   = this.index[ id ] || {};
			var parent = info.parentId ? ( ( this.nodeOf( info.parentId ) || {} ).type || '' ) : '';
			var orig   = JSON.parse( JSON.stringify( node ) );
			var st = this._aiLay = { id: id, kind: kind, orig: orig, domId: id, list: [], pick: -1, device: this.device || 'desktop', seq: 0, done: false };

			var $s = st.$el = $( '<div class="fw-le-ailay" role="dialog" aria-label="AI layout proposals">' +
				'<div class="fw-le-ailay__head"><strong></strong><span class="fw-le-ailay__status"></span>' +
				'<span class="fw-le-ailay__devs"></span><button type="button" class="fw-le-ailay__x" aria-label="Close">×</button></div>' +
				'<div class="fw-le-ailay__cards"></div>' +
				'<div class="fw-le-ailay__foot"><button type="button" class="button fw-le-ailay__cancel">Cancel</button>' +
				'<button type="button" class="button button-primary fw-le-ailay__keep" disabled>Keep this one</button></div></div>' ).appendTo( 'body' );
			$s.find( 'strong' ).text( kind === 'responsive' ? 'Make responsive' : 'Design variations' );
			if ( kind === 'responsive' ) {
				[ [ 'desktop', 'Desktop' ], [ 'tablet', 'Tablet' ], [ 'mobile', 'Phone' ] ].forEach( function ( d ) {
					$( '<button type="button" class="fw-le-ailay__dev"></button>' ).attr( 'data-device', d[ 0 ] ).text( d[ 1 ] ).appendTo( $s.find( '.fw-le-ailay__devs' ) );
				} );
				this.setDevice( 'tablet' );
			}
			var mark = function () { $s.find( '.fw-le-ailay__dev' ).each( function () { this.classList.toggle( 'is-on', this.getAttribute( 'data-device' ) === self.device ); } ); };
			mark();
			$s.on( 'click', '.fw-le-ailay__dev', function () { self.setDevice( this.getAttribute( 'data-device' ) ); mark(); } );
			$s.on( 'click', '.fw-le-ailay__x, .fw-le-ailay__cancel', function () { self.aiLayoutClose( false ); } );
			$s.on( 'click', '.fw-le-ailay__keep', function () { self.aiLayoutClose( true ); } );
			$s.on( 'click', '.fw-le-ailay__card', function () { self.aiLayoutPreview( +this.getAttribute( 'data-i' ) ); } );
			$( document ).on( 'keydown.fwAiLay', function ( e ) { if ( e.key === 'Escape' ) { self.aiLayoutClose( false ); } } );

			var status = function ( t ) { if ( self._aiLay === st ) { $s.find( '.fw-le-ailay__status' ).text( t ? t + '…' : '' ); } };
			this.toFrame( 'select-item', { id: id, scroll: true } );
			api.proposeLayout( kind, orig, parent, status ).then( function ( res ) {
				if ( self._aiLay !== st ) { return; }
				st.list = ( res && res.proposals ) || [];
				var $c = $s.find( '.fw-le-ailay__cards' ).empty();
				$( '<button type="button" class="fw-le-ailay__card is-on" data-i="-1"><b>Original</b><span>As it is now.</span></button>' ).appendTo( $c );
				st.list.forEach( function ( p, i ) {
					var $b = $( '<button type="button" class="fw-le-ailay__card"><b></b><span></span></button>' ).attr( 'data-i', i ).appendTo( $c );
					$b.find( 'b' ).text( p.label ); $b.find( 'span' ).text( p.why || '' );
				} );
				var dropped = ( res && res.dropped ) || [];
				status( '' );
				$s.find( '.fw-le-ailay__status' ).text( st.list.length
					? 'Click a proposal to preview it' + ( dropped.length ? ' (' + dropped.length + ' more did not pass the checks)' : '' ) + '.'
					: 'No usable proposal this time' + ( dropped.length ? ': ' + dropped[ 0 ] : '.' ) + ' Try again, or ask in the AI panel.' );
				if ( st.list.length ) { self.aiLayoutPreview( 0 ); }
			}, function ( e ) {
				if ( self._aiLay !== st ) { return; }
				$s.find( '.fw-le-ailay__status' ).text( 'The AI could not answer: ' + ( ( e && e.message ) || 'unknown error' ) );
			} );
		},

		/** Show proposal i (-1 = the original) on the canvas, in place of whatever is there now. */
		aiLayoutPreview: function ( i ) {
			var st = this._aiLay, self = this;
			if ( ! st || ( i >= 0 && ! st.list[ i ] ) ) { return; }
			var node = i < 0 ? st.orig : st.list[ i ].node;
			var seq = ++st.seq;
			st.$el.find( '.fw-le-ailay__card' ).removeClass( 'is-on' ).filter( '[data-i="' + i + '"]' ).addClass( 'is-on' );
			st.$el.find( '.fw-le-ailay__keep' ).prop( 'disabled', i < 0 );
			this.ajax( cfg.actions.renderItem, { item: JSON.stringify( node ) }, function ( resp ) {
				if ( self._aiLay !== st || seq !== st.seq ) { return; } // a later click won
				if ( resp && resp.success && resp.data && typeof resp.data.html === 'string' ) {
					self.toFrame( 'replace', { id: st.domId, html: resp.data.html, styles: resp.data.styles } );
					st.domId = ( node.atts && node.atts.unique_id ) || st.domId;
					st.pick = i;
				} else {
					st.$el.find( '.fw-le-ailay__status' ).text( 'That proposal could not be drawn.' );
				}
			} );
		},

		/** Close the picker. keep = put the previewed proposal into the page as one undo step. */
		aiLayoutClose: function ( keep ) {
			var st = this._aiLay, self = this;
			if ( ! st ) { return; }
			this._aiLay = null;
			st.seq++;
			$( document ).off( 'keydown.fwAiLay' );
			st.$el.remove();
			var info = this.index[ st.id ];
			if ( keep && st.pick >= 0 && info && info.siblings ) {
				var nu  = JSON.parse( JSON.stringify( st.list[ st.pick ].node ) );
				var at  = info.siblings.indexOf( info.node );
				if ( at > -1 ) {
					this.recordHistory();
					info.siblings.splice( at, 1, nu );
					this.rebuildIndex();
					this.markDirty();
					this.syncFrameModel();
					this.refreshNavigator();
					var nid = ( nu.atts && nu.atts.unique_id ) || st.id;
					window.setTimeout( function () { self.toFrame( 'select-item', { id: nid } ); }, 300 );
					notify( 'Layout kept. Undo (Ctrl+Z) puts the previous one back.', 'success' );
					if ( st.kind === 'responsive' ) { this.setDevice( st.device ); }
					return;
				}
			}
			// Cancel: draw the original back where the preview is.
			if ( st.domId !== st.id || st.pick >= 0 ) {
				this.ajax( cfg.actions.renderItem, { item: JSON.stringify( st.orig ) }, function ( resp ) {
					if ( resp && resp.success && resp.data ) {
						self.toFrame( 'replace', { id: st.domId, html: resp.data.html, styles: resp.data.styles } );
					}
				} );
			}
			if ( st.kind === 'responsive' ) { this.setDevice( st.device ); }
		},

		askAiAboutItem: function ( id ) {
			var api = window.upwAiAssistant;
			if ( ! api || typeof api.openForElement !== 'function' ) {
				if ( api && typeof api.open === 'function' ) { api.open(); }
				else { notify( 'The AI Assistant extension is not active.', 'error' ); }
				return;
			}
			if ( id && this.index[ id ] ) {
				this.toFrame( 'select-item', { id: id, scroll: true } );
				api.openForElement( this.describeItemForAI( id ) );
			} else {
				api.openForElement( null );
			}
		},

		/** A compact description of an item for the AI panel: its id (so the model can
		 *  find it in the tree), a human label, its shortcode/type, and its ancestor
		 *  path (Section › Column › Button). */
		describeItemForAI: function ( id ) {
			var entry = this.index[ id ];
			if ( ! entry ) { return null; }
			var chain = [], cur = id, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				chain.unshift( labelFor( this.index[ cur ].node ) );
				cur = this.index[ cur ].parentId;
			}
			return {
				id:    id,
				label: labelFor( entry.node ),
				type:  tagFor( entry.node ),
				path:  chain.join( ' › ' )
			};
		},

		/** Reflect the canvas selection as a clickable breadcrumb of the item's
		 *  ancestor chain (Section ▸ Column ▸ Element). Clicking a crumb selects
		 *  that ancestor — a quick way to step up from a nested element to its
		 *  column or section. */
		onSelect: function ( payload ) {
			var self = this;
			if ( ! this.$.breadcrumb ) {
				this.$.breadcrumb = $( '<span class="fw-le-breadcrumb" />' )
					.appendTo( '#fw-le-toolbar .fw-le-toolbar__group--left' );
				this.$.breadcrumb.on( 'click', '.fw-le-crumb:not(.is-active)', function () {
					self.toFrame( 'select-item', { id: this.getAttribute( 'data-id' ), scroll: false } );
				} );
			}

			this.$.breadcrumb.empty();
			var id = payload && payload.id;
			this.selectedId = ( id && this.index[ id ] ) ? id : null;
			$( '#fw-le-play' ).prop( 'disabled', ! this.selectedId );
		this.selectedIds = this.selectedId ? [ this.selectedId ] : [];
		this._selAnchor = this.selectedId;
		this.applyMultiHighlight();
			// Reflect the canvas selection in the Structure tree (highlight + reveal).
			if ( this.$.nav ) { this.highlightTreeRow( this.selectedId, $( 'body' ).hasClass( 'fw-le-nav-open' ) ); }
			if ( ! id || ! this.index[ id ] ) { return; }

			// Walk parentIds (root → selected).
			var chain = [], cur = id, guard = 0;
			while ( cur && this.index[ cur ] && guard++ < 30 ) {
				chain.unshift( { id: cur, label: labelFor( this.index[ cur ].node ) } );
				cur = this.index[ cur ].parentId;
			}

			chain.forEach( function ( c, i ) {
				self.$.breadcrumb.append( '<span class="fw-le-crumb-sep">▸</span>' );
				var $c = $( '<button type="button" class="fw-le-crumb" />' ).attr( 'data-id', c.id ).text( c.label );
				if ( i === chain.length - 1 ) { $c.addClass( 'is-active' ); }
				self.$.breadcrumb.append( $c );
			} );
		},

		/* ---- editing (Phase 2) ----------------------------------------- */

		openEditor: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { this.log( 'openEditor: unknown id', id ); return; }

			var self = this;
			this.log( 'openEditor', id, 'tag:', tagFor( node ) );

			// The options runtime (fw.OptionsModal) may load slightly late (e.g.
			// deferred scripts), so wait for it rather than bailing immediately.
			this.whenRuntimeReady( function ( ok ) {
				if ( ! ok ) {
					self.log( 'openEditor: options runtime UNAVAILABLE', {
						fw:    typeof fw,
						Modal: ( typeof fw !== 'undefined' && fw ) ? typeof fw.OptionsModal : 'n/a'
					} );
					notify( 'The options editor could not load. Please check the browser console.', 'error' );
					return;
				}

				self.fetchOptions( tagFor( node ), function ( options, popupSize ) {
					if ( self.modal ) { try { self.modal.close(); } catch ( e ) {} }

					// Use the shortcode's own popup_size (matches the classic builder);
					// fall back to large for containers / medium for leaves.
					var size = ( popupSize === 'small' || popupSize === 'medium' || popupSize === 'large' || popupSize === 'full' )
						? popupSize
						: ( isContainer( node ) ? 'large' : 'medium' );

					self.log( 'opening modal for', id, 'with', ( options || [] ).length, 'option groups', 'size:', size );
					self.modalItemId = id;   // the element whose options are open (Interactions' "Pick on the page")
					self.modal = new fw.OptionsModal( {
						title:   labelFor( node ),
						options: options,
						values:  node.atts || {},
						size:    size
					} );

					// One undo entry per edit session: snapshot the pre-edit model
					// now, and commit it to history only on the first real change.
					var preState = self.snapshot();
					var recorded = false;

					self.modal.on( 'change:values', function ( modal, values ) {
						if ( ! recorded ) { self.recordHistory( preState ); recorded = true; }
						node.atts = $.extend( {}, node.atts, values );
						self.markDirty();
						// Keep the canvas index in sync so modal edits (e.g. the "Hide
						// on" checkboxes, or a renamed css_id) are reflected by the eye /
						// dimming / labels — not just the re-rendered HTML.
						self.syncFrameModel();
						self.renderItem( id );
					} );

					self.modal.open();

					// Max Width is an AUTO-only field, exactly as in the page builder
					// (see column/includes/page-builder-column-item/static/js/scripts.js).
					// Without this the Live Editor offered the control on fixed-fraction
					// columns, where it does nothing.
					//
					// Same CSS approach as the builder rather than a .hide(): the Layout
					// tab renders lazily, so hiding on open runs before the field exists.
					// Tagging the modal lets the rule apply whenever the field paints.
					if ( node && node.type === 'column' ) {
						if ( ! document.getElementById( 'fw-col-mw-css' ) ) {
							var mwStyle = document.createElement( 'style' );
							mwStyle.id = 'fw-col-mw-css';
							mwStyle.textContent = '.fw-col-mw-hide .fw-backend-option:has([name*="[max_width]"]){display:none !important;}';
							( document.head || document.documentElement ).appendChild( mwStyle );
						}
						var colW   = String( node.width || '' );
						var isAuto = ( colW === 'col' || colW === 'auto' );
						window.setTimeout( function () {
							$( '.fw-options-modal' ).filter( ':visible' ).last()
								.toggleClass( 'fw-col-mw-hide', ! isAuto );
						}, 0 );
					}
				} );
			} );
		},

		/** Poll for fw.OptionsModal (handles deferred/late runtime). cb(true|false). */
		whenRuntimeReady: function ( cb ) {
			var tries = 0;
			( function check() {
				if ( typeof fw !== 'undefined' && fw && fw.OptionsModal ) { cb( true ); return; }
				if ( ++tries > 30 ) { cb( false ); return; } // ~3s
				window.setTimeout( check, 100 );
			} )();
		},

		/** An element type's option definitions. They never change while the
		 *  editor is open, so each type is fetched once (and a request already
		 *  on its way is shared) instead of once per opening. */
		fetchOptions: function ( tag, cb ) {
			var cache = this._optionsCache || ( this._optionsCache = {} );

			if ( ! cache[ tag ] ) {
				var d = $.Deferred();
				cache[ tag ] = d;
				this.ajax( cfg.actions.itemOptions, { tag: tag }, function ( resp ) {
					if ( resp && resp.success && resp.data && resp.data.options ) {
						d.resolve( resp.data.options, resp.data.popup_size || '' );
					} else {
						delete cache[ tag ];
						d.reject();
						window.console && console.error( '[fw-le-shell] options load failed', resp );
					}
				} );
				d.fail( function () { delete cache[ tag ]; } );
				// ajax() only reports a network failure to the console: forget the
				// entry after a while so a later attempt can retry.
				window.setTimeout( function () { if ( d.state() === 'pending' ) { delete cache[ tag ]; } }, 30000 );
			}

			if ( cb ) { cache[ tag ].done( cb ); }
			return cache[ tag ];
		},

		/** The pointer rests on an element in the canvas: fetch its option
		 *  definitions and build its settings panel in the background, so a
		 *  click opens it without waiting on the server. */
		prefetchEditor: function ( id ) {
			var self = this;
			window.clearTimeout( this._prefetchTimer );
			if ( ! id ) { return; }
			this._prefetchTimer = window.setTimeout( function () {
				var node = self.nodeOf( id );
				if ( ! node || typeof fw === 'undefined' || ! fw.options || ! fw.options.fetchHtml || ! fw.options.fetchHtml.prefetch ) { return; }
				self.fetchOptions( tagFor( node ), function ( options ) {
					fw.options.fetchHtml.prefetch( options, node.atts || {}, { remote_tabs: true } );
				} );
			}, 200 );
		},

		renderItem: function ( id ) {
			var node = this.nodeOf( id );
			if ( ! node ) { return; }
			var self = this;

			window.clearTimeout( this.renderTimers[ id ] );
			this.renderTimers[ id ] = window.setTimeout( function () {
				// Only the newest render of an element may land: abort the one
				// still on its way (its server work is wasted anyway), and ignore
				// any older answer that arrives late, so the canvas never steps
				// back to an earlier state of the element.
				var xhrs = self._renderXhr || ( self._renderXhr = {} ),
					seqs = self._renderSeq || ( self._renderSeq = {} ),
					seq  = seqs[ id ] = ( seqs[ id ] || 0 ) + 1;
				if ( xhrs[ id ] && xhrs[ id ].readyState !== 4 ) { try { xhrs[ id ].abort(); } catch ( e ) {} }
				xhrs[ id ] = self.ajax( cfg.actions.renderItem, { item: JSON.stringify( node ) }, function ( resp ) {
					if ( seq !== seqs[ id ] ) { return; }
					if ( resp && resp.success && resp.data && typeof resp.data.html === 'string' ) {
						self.toFrame( 'replace', { id: id, html: resp.data.html, styles: resp.data.styles } );
					} else {
						window.console && console.error( '[fw-le-shell] render failed', resp );
					}
				} );
			}, 250 );
		},

		ajax: function ( action, data, cb ) {
			return $.post( cfg.ajaxUrl, $.extend( {
				action:  action,
				post_id: cfg.postId,
				nonce:   cfg.nonce
			}, data ) ).done( cb ).fail( function ( xhr, status ) {
				if ( status === 'abort' ) { return; }
				window.console && console.error( '[fw-le-shell] ajax error', action, xhr && xhr.status );
			} );
		},

		/* ---- undo / redo ----------------------------------------------- */

		/** A deep, detached copy of the current model (the unit of history). */
		snapshot: function () {
			return JSON.parse( JSON.stringify( this.model ) );
		},

		/** Push a pre-mutation model state onto the undo stack (capping its size)
		 *  and clear the redo stack. Pass an explicit snapshot, or omit to capture
		 *  the current model now (call BEFORE the mutation). */
		recordHistory: function ( state ) {
			this.undoStack.push( state || this.snapshot() );
			if ( this.undoStack.length > HISTORY_MAX ) { this.undoStack.shift(); }
			this.redoStack.length = 0;
			this.refreshUndoRedo();
		},

		undo: function () {
			if ( ! this.undoStack.length ) { return; }
			this.redoStack.push( this.snapshot() );
			this.model = this.undoStack.pop();
			this.afterHistoryRestore();
		},

		redo: function () {
			if ( ! this.redoStack.length ) { return; }
			this.undoStack.push( this.snapshot() );
			this.model = this.redoStack.pop();
			this.afterHistoryRestore();
		},

		/** Rebuild index + re-render the whole canvas from the restored model. */
		afterHistoryRestore: function () {
			if ( this.modal ) { try { this.modal.close(); } catch ( e ) {} this.modal = null; }
			this.rebuildIndex();
			this.markDirty();
			this.refreshUndoRedo();
			this.refreshNavigator();
			this.renderPageToCanvas();
		},

		/** Server-render the entire model and swap it into the canvas wholesale —
		 *  the robust way to reflect an undo/redo regardless of which granular DOM
		 *  ops produced the change. */
		renderPageToCanvas: function () {
			var self = this;
			this.ajax( cfg.actions.renderPage, { json: JSON.stringify( this.model ) }, function ( r ) {
				if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
					self.syncFrameModel();
					self.toFrame( 'render-page', { html: r.data.html } );
				} else {
					window.console && console.error( '[fw-le-shell] render-page failed', r );
				}
			} );
		},

		refreshUndoRedo: function () {
			if ( this.$.undo ) { this.$.undo.prop( 'disabled', ! this.undoStack.length ); }
			if ( this.$.redo ) { this.$.redo.prop( 'disabled', ! this.redoStack.length ); }
		},

		onKeydown: function ( e ) {
			var t = e.target, tag = t && t.tagName;
			var inField = ( tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ( t && t.isContentEditable ) );
			if ( ! ( e.ctrlKey || e.metaKey ) ) {
				// "?" (Shift+/) opens the keyboard-shortcuts cheatsheet — but not while
				// typing, and not while the command palette owns the keyboard.
				if ( e.key === '?' && ! inField && ! this.$.cmdk ) { e.preventDefault(); this.toggleShortcuts(); }
				// Alt + ↑/↓ nudges the selected element among its siblings (no drag).
				else if ( e.altKey && ! inField && this.selectedId && ( e.key === 'ArrowUp' || e.key === 'ArrowDown' ) ) {
					e.preventDefault(); this.nudgeItem( e.key === 'ArrowUp' ? -1 : 1 );
				}
				// Esc leaves distraction-free mode.
				else if ( e.key === 'Escape' && document.body.classList.contains( 'fw-le-zen' ) ) {
					e.preventDefault(); this.toggleZen();
				}
				return;
			}
			var k = ( e.key || '' ).toLowerCase();
			// Save works everywhere — including inside modal fields — and blocks the
			// browser's own Save-page dialog.
			if ( k === 's' ) { e.preventDefault(); this.onSave(); return; }
			// Command palette works everywhere, including inside the palette's own input.
			if ( k === 'k' ) { e.preventDefault(); this.toggleCommandPalette(); return; }
			// Let form fields (e.g. the options modal) keep their native undo.
			if ( inField ) { return; }
			if ( k === 'z' && ! e.shiftKey ) { e.preventDefault(); this.undo(); }
			else if ( k === 'y' || ( k === 'z' && e.shiftKey ) ) { e.preventDefault(); this.redo(); }
		else if ( ( k === 'd' || k === 'c' || k === 'v' ) && document.body.classList.contains( 'fw-le-nav-open' ) && this.selectedId ) {
			e.preventDefault();
			if ( k === 'd' ) { this.bulkDuplicate(); }
			else if ( k === 'c' ) { this.copyItem( this.selectedId ); }
			else { this.pasteItem( this.selectedId ); }
		}
		},

		/* ---- command palette (Ctrl / Cmd + K) -------------------------- *
		 * A quick launcher: fuzzy-search every toolbar action AND every element on
		 * the page, then run / jump with the keyboard. Lives in the shell (it has the
		 * item index + the actions). Esc or click-away closes it. */
		toggleCommandPalette: function () {
			if ( this.$.cmdk ) { this.closeCommandPalette(); } else { this.openCommandPalette(); }
		},

		/** Select + scroll to an item on the canvas (a palette "element" result). */
		jumpToItem: function ( id ) {
			if ( ! this.index[ id ] ) { return; }
			this.toFrame( 'select-item', { id: id, scroll: true } );
			this.onSelect( { id: id } );
		},

		/** The command list: toolbar actions first, then a jump for every element. */
		cmdkCommands: function () {
			var self = this, cmds = [];
			function act( label, hint, run, keywords ) {
				cmds.push( { kind: 'action', label: label, hint: hint || '', run: run, key: ( label + ' ' + ( keywords || '' ) ).toLowerCase() } );
			}
			act( 'Save', 'Ctrl+S', function () { self.onSave(); } );
			act( 'Undo', 'Ctrl+Z', function () { self.undo(); } );
			act( 'Redo', 'Ctrl+Y', function () { self.redo(); } );
			act( 'Add element', '', function () { if ( self.$.addBtn && ! $( 'body' ).hasClass( 'fw-le-panel-open' ) ) { self.$.addBtn.trigger( 'click' ); } }, 'insert widget block' );
			act( 'Add section', '', function () { self.openStructurePicker(); }, 'row layout structure' );
			act( 'Structure panel', '', function () { if ( self.$.navBtn && ! $( 'body' ).hasClass( 'fw-le-nav-open' ) ) { self.$.navBtn.trigger( 'click' ); } }, 'navigator tree outline' );
			if ( self.$.tplBtn ) { act( 'Templates', '', function () { if ( ! $( 'body' ).hasClass( 'fw-le-tpl-open' ) ) { self.$.tplBtn.trigger( 'click' ); } }, 'reusable saved' ); }
			if ( self.$.histBtn ) { act( 'History', '', function () { if ( ! $( 'body' ).hasClass( 'fw-le-history-open' ) ) { self.$.histBtn.trigger( 'click' ); } }, 'revisions versions restore' ); }
			act( 'Preview', '', function () { self.onPreview(); }, 'view' );
			act( 'Open in backend builder', '', function () { self.onBackend(); }, 'edit backend classic' );
			// One entry per preview size in the toolbar (Fit, then the fixed frames this site has).
			var seenDev = {};
			$( '#fw-le-devices .fw-le-device' ).each( function () {
				var d = this.getAttribute( 'data-device' ), t = this.getAttribute( 'title' ) || d;
				if ( seenDev[ d ] ) { return; }
				seenDev[ d ] = 1;
				act( 'Device: ' + t, '', function () { self.setDevice( d ); }, 'responsive breakpoint screen size ' + d + ( d === 'mobile' || d === 'landscape' ? ' phone' : '' ) );
			} );
			act( 'Toggle wireframe', '', function () { self.toggleWireframe(); }, 'outline structure x-ray skeleton' );
			act( 'Toggle box model', '', function () { self.toggleBoxModel(); }, 'margin padding devtools inspect spacing' );
			act( 'Find & replace text', '', function () { self.openFindReplace(); }, 'search swap change copy' );
			act( 'Edit spacing of selection', '', function () { self.openSpacingEditor(); }, 'margin padding quick style' );
			act( 'Move selection up', '', function () { self.nudgeItem( -1 ); }, 'reorder nudge alt arrow' );
			act( 'Move selection down', '', function () { self.nudgeItem( 1 ); }, 'reorder nudge alt arrow' );
			act( 'Distraction-free mode', '', function () { self.toggleZen(); }, 'zen focus fullscreen hide panels' );
			act( 'Copy element as JSON', '', function () { self.copyElementJson(); }, 'export clipboard snippet' );
			act( 'Paste element from JSON', '', function () { self.openPasteJson(); }, 'import insert snippet' );
			act( 'Check contrast of selection', '', function () { if ( self.selectedId ) { self.toFrame( 'contrast', { id: self.selectedId } ); } else { notify( 'Select a text element first.', 'warning' ); } }, 'accessibility a11y wcag color' );
			act( 'Add / edit note on selection', '', function () { self.openNote(); }, 'comment annotation review handoff' );
			act( 'Zoom in', '', function () { self.zoomBy( 1 ); }, 'canvas scale' );
			act( 'Zoom out', '', function () { self.zoomBy( -1 ); }, 'canvas scale' );
			act( 'Reset zoom', '', function () { self.resetZoom(); }, 'canvas scale 100' );
			act( 'Fit to width', '', function () { self.fitZoom(); }, 'canvas scale zoom' );
			act( 'Page check', '', function () { self.openPageCheck(); }, 'audit lint issues accessibility links' );
			if ( cfg.settingsUrl ) {
				act( 'Theme colours & fonts', '', function () {
					window.open( cfg.settingsUrl + ( cfg.settingsUrl.indexOf( '?' ) > -1 ? '&' : '?' ) + 'fw-open-tab=general_settings_container,tab_base', '_blank', 'noopener' );
				}, 'global palette design typography brand recolor colors' );
			}
			act( 'Keyboard shortcuts', '?', function () { self.openShortcuts(); }, 'help keys cheatsheet' );
			if ( window.upwAiAssistant && typeof window.upwAiAssistant.openForElement === 'function' ) {
				act( 'Ask AI about the selection\u2026', '', function () { self.askAiAboutItem( self.selectedId ); }, 'assistant chat improve' );
			}
			act( 'Exit editor', '', function () { self.onExit(); }, 'close leave' );

			var seen = 0;
			for ( var id in this.index ) {
				if ( ! this.index.hasOwnProperty( id ) ) { continue; }
				var node = this.index[ id ].node;
				if ( ! node ) { continue; }
				var chain = [], cur = id, guard = 0;
				while ( cur && this.index[ cur ] && guard++ < 30 ) { chain.unshift( labelFor( this.index[ cur ].node ) ); cur = this.index[ cur ].parentId; }
				var path = chain.slice( 0, -1 ).join( ' \u203a ' );
				cmds.push( {
					kind: 'element', id: id, label: labelFor( node ), hint: path,
					run: ( function ( eid ) { return function () { self.jumpToItem( eid ); }; }( id ) ),
					key: ( labelFor( node ) + ' ' + path + ' ' + tagFor( node ) ).toLowerCase()
				} );
				if ( ++seen > 500 ) { break; }
			}
			return cmds;
		},

		openCommandPalette: function () {
			if ( this.$.cmdk ) { return; }
			var self = this;
			var all = this.cmdkCommands();
			var $bg = this.$.cmdk = $(
				'<div class="fw-le-cmdk-backdrop">' +
					'<div class="fw-le-cmdk" role="dialog" aria-modal="true">' +
						'<input type="text" class="fw-le-cmdk__input" placeholder="Type a command, or search elements\u2026" aria-label="Command palette" />' +
						'<div class="fw-le-cmdk__list" role="listbox"></div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			var $input = $bg.find( '.fw-le-cmdk__input' );
			var $list = $bg.find( '.fw-le-cmdk__list' );
			var active = 0, shown = [];

			function score( c, q ) {
				if ( ! q ) { return c.kind === 'action' ? 2 : 1; }
				var key = c.key, i = key.indexOf( q );
				if ( i === 0 ) { return 100; }
				if ( i > 0 ) { return 60; }
				var qi = 0;
				for ( var k = 0; k < key.length && qi < q.length; k++ ) { if ( key.charAt( k ) === q.charAt( qi ) ) { qi++; } }
				return qi === q.length ? 20 : -1;
			}
			function render() {
				var q = $.trim( $input.val() ).toLowerCase();
				shown = all.map( function ( c ) { return { c: c, s: score( c, q ) }; } )
					.filter( function ( x ) { return x.s >= 0; } )
					.sort( function ( a, b ) { return b.s - a.s; } )
					.slice( 0, 60 ).map( function ( x ) { return x.c; } );
				if ( active >= shown.length ) { active = 0; }
				var html = '';
				shown.forEach( function ( c, i ) {
					html += '<div class="fw-le-cmdk__item' + ( i === active ? ' is-active' : '' ) + '" data-i="' + i + '" role="option">' +
						'<span class="fw-le-cmdk__kind fw-le-cmdk__kind--' + c.kind + '">' + ( c.kind === 'element' ? '\u25c6' : '\u26a1' ) + '</span>' +
						'<span class="fw-le-cmdk__label">' + escHtml( c.label ) + '</span>' +
						( c.hint ? '<span class="fw-le-cmdk__hint">' + escHtml( c.hint ) + '</span>' : '' ) +
					'</div>';
				} );
				$list.html( html || '<div class="fw-le-cmdk__empty">No matches</div>' );
				var a = $list.find( '.is-active' )[ 0 ];
				if ( a && a.scrollIntoView ) { a.scrollIntoView( { block: 'nearest' } ); }
			}
			function run( i ) {
				var c = shown[ i ];
				if ( ! c ) { return; }
				self.closeCommandPalette();
				try { c.run(); } catch ( e ) { window.console && console.error( '[fw-le-shell] cmdk', e ); }
			}
			$input.on( 'input', function () { active = 0; render(); } );
			$input.on( 'keydown', function ( e ) {
				if ( e.key === 'ArrowDown' ) { e.preventDefault(); active = Math.min( active + 1, shown.length - 1 ); render(); }
				else if ( e.key === 'ArrowUp' ) { e.preventDefault(); active = Math.max( active - 1, 0 ); render(); }
				else if ( e.key === 'Enter' ) { e.preventDefault(); run( active ); }
				else if ( e.key === 'Escape' ) { e.preventDefault(); self.closeCommandPalette(); }
			} );
			$list.on( 'mousemove', '.fw-le-cmdk__item', function () {
				active = + $( this ).attr( 'data-i' );
				$list.find( '.is-active' ).removeClass( 'is-active' );
				$( this ).addClass( 'is-active' );
			} );
			$list.on( 'click', '.fw-le-cmdk__item', function () { run( + $( this ).attr( 'data-i' ) ); } );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closeCommandPalette(); } } );
			render();
			$input.trigger( 'focus' );
		},

		closeCommandPalette: function () {
			if ( this.$.cmdk ) { this.$.cmdk.remove(); this.$.cmdk = null; }
		},
		/* ---- wireframe (structural x-ray) ------------------------------ */
		toggleWireframe: function () {
			this.wireframeOn = ! this.wireframeOn;
			this.toFrame( 'toggle-wireframe', { on: this.wireframeOn } );
		},

		/* ---- box-model visualiser -------------------------------------- */
		toggleBoxModel: function () {
			this.boxModelOn = ! this.boxModelOn;
			this.toFrame( 'toggle-boxmodel', { on: this.boxModelOn } );
			this.setStatus( 'ready', this.boxModelOn ? 'Box model: hover elements' : 'Box model off' );
		},

		/* ---- keyboard shortcuts cheatsheet ----------------------------- */
		toggleShortcuts: function () {
			if ( this.$.help ) { this.closeShortcuts(); } else { this.openShortcuts(); }
		},
		openShortcuts: function () {
			if ( this.$.help ) { return; }
			var self = this;
			var mod = ( navigator.platform && /mac/i.test( navigator.platform ) ) ? '\u2318' : 'Ctrl';
			var rows = [
				[ mod + ' K', 'Command palette' ],
				[ mod + ' S', 'Save' ],
				[ mod + ' Z', 'Undo' ],
				[ mod + ' Y', 'Redo' ],
				[ mod + ' D', 'Duplicate selected (Structure panel)' ],
				[ mod + ' C / ' + mod + ' V', 'Copy / Paste selected (Structure panel)' ],
				[ 'Del', 'Delete selected (Structure panel)' ],
				[ '\u2191 \u2193', 'Move through the Structure tree' ],
				[ 'Alt \u2191 / \u2193', 'Move the selected element up / down' ],
				[ 'Double-click', 'Edit text inline / rename a section' ],
				[ 'Right-click', 'Element actions menu' ],
				[ '?', 'This help' ],
				[ 'Esc', 'Close a panel or dialog' ]
			];
			var body = rows.map( function ( r ) {
				return '<div class="fw-le-help__row"><kbd>' + escHtml( r[ 0 ] ) + '</kbd><span>' + escHtml( r[ 1 ] ) + '</span></div>';
			} ).join( '' );
			var $bg = this.$.help = $(
				'<div class="fw-le-help-backdrop">' +
					'<div class="fw-le-help" role="dialog" aria-modal="true">' +
						'<div class="fw-le-help__head"><strong>Keyboard shortcuts</strong>' +
							'<button type="button" class="fw-le-help__close" aria-label="Close">&times;</button></div>' +
						'<div class="fw-le-help__body">' + body + '</div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closeShortcuts(); } } );
			$bg.find( '.fw-le-help__close' ).on( 'click', function () { self.closeShortcuts(); } );
			this._helpEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closeShortcuts(); } };
			document.addEventListener( 'keydown', this._helpEsc, true );
		},
		closeShortcuts: function () {
			if ( this.$.help ) { this.$.help.remove(); this.$.help = null; }
			if ( this._helpEsc ) { document.removeEventListener( 'keydown', this._helpEsc, true ); this._helpEsc = null; }
		},
		/* ---- find & replace (text content across the page) ------------- */

		/** Content-text att keys for a tag (text / textarea / wp-editor), cached. */
		contentKeysForTag: function ( tag, cb ) {
			this._contentKeys = this._contentKeys || {};
			if ( this._contentKeys[ tag ] ) { cb( this._contentKeys[ tag ] ); return; }
			var self = this;
			this.fetchOptions( tag, function ( options ) {
				var types = optionLeafTypes( options );
				self._contentKeys[ tag ] = Object.keys( types ).filter( function ( k ) { return isContentTextKey( k, types[ k ] ); } );
				cb( self._contentKeys[ tag ] );
			} );
		},

		/** Resolve content keys for every tag on the page, then run `done`. */
		prepFindReplace: function ( done ) {
			var self = this, tags = {};
			Object.keys( this.index ).forEach( function ( id ) {
				var n = self.index[ id ].node; if ( n ) { tags[ tagFor( n ) ] = 1; }
			} );
			var list = Object.keys( tags ), left = list.length;
			if ( ! left ) { done(); return; }
			list.forEach( function ( t ) { self.contentKeysForTag( t, function () { if ( --left === 0 ) { done(); } } ); } );
		},

		/** Count occurrences of `find` in every content-text att; when `replace` is a
		 *  string, apply them too. Returns the match count. Literal (regex-escaped). */
		scanFindReplace: function ( find, replace, caseSensitive ) {
			if ( ! find ) { return 0; }
			var self = this, total = 0, doReplace = ( typeof replace === 'string' );
			var re = new RegExp( find.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ), caseSensitive ? 'g' : 'gi' );
			Object.keys( this.index ).forEach( function ( id ) {
				var node = self.index[ id ].node; if ( ! node || ! node.atts ) { return; }
				var keys = ( self._contentKeys && self._contentKeys[ tagFor( node ) ] ) || [];
				keys.forEach( function ( k ) {
					var v = node.atts[ k ];
					if ( typeof v !== 'string' || ! v ) { return; }
					var m = v.match( re );
					if ( ! m ) { return; }
					total += m.length;
					if ( doReplace ) { node.atts[ k ] = v.replace( re, replace ); }
				} );
			} );
			return total;
		},

		openFindReplace: function () {
			if ( this.$.fr ) { return; }
			var self = this;
			var $bg = this.$.fr = $(
				'<div class="fw-le-fr-backdrop">' +
					'<div class="fw-le-fr" role="dialog" aria-modal="true">' +
						'<div class="fw-le-fr__head"><strong>Find &amp; replace text</strong>' +
							'<button type="button" class="fw-le-fr__close" aria-label="Close">&times;</button></div>' +
						'<div class="fw-le-fr__body">' +
							'<input type="text" class="fw-le-fr__find" placeholder="Find\u2026" aria-label="Find" />' +
							'<input type="text" class="fw-le-fr__replace" placeholder="Replace with\u2026" aria-label="Replace with" />' +
							'<label class="fw-le-fr__opt"><input type="checkbox" class="fw-le-fr__case" /> Match case</label>' +
							'<div class="fw-le-fr__foot"><span class="fw-le-fr__count"></span>' +
								'<button type="button" class="fw-le-fr__apply" disabled>Replace all</button></div>' +
						'</div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			var $find = $bg.find( '.fw-le-fr__find' ), $rep = $bg.find( '.fw-le-fr__replace' ),
				$case = $bg.find( '.fw-le-fr__case' ), $count = $bg.find( '.fw-le-fr__count' ), $apply = $bg.find( '.fw-le-fr__apply' );
			var ready = false;
			$count.text( 'Scanning page\u2026' );
			this.prepFindReplace( function () { ready = true; recount(); } );
			function recount() {
				if ( ! ready ) { return; }
				var fnd = $find.val();
				if ( ! fnd ) { $count.text( '' ); $apply.prop( 'disabled', true ); return; }
				var n = self.scanFindReplace( fnd, null, $case.prop( 'checked' ) );
				$count.text( n ? ( n + ' match' + ( n === 1 ? '' : 'es' ) ) : 'No matches' );
				$apply.prop( 'disabled', ! n );
			}
			$find.on( 'input', recount );
			$case.on( 'change', recount );
			$apply.on( 'click', function () {
				var fnd = $find.val(); if ( ! fnd ) { return; }
				self.recordHistory();
				var n = self.scanFindReplace( fnd, String( $rep.val() ), $case.prop( 'checked' ) );
				if ( n ) { self.markDirty(); self.syncFrameModel(); self.renderPageToCanvas(); self.refreshNavigator(); }
				$count.text( n + ' replaced' );
				$apply.prop( 'disabled', true );
				window.setTimeout( function () { self.closeFindReplace(); }, 800 );
			} );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closeFindReplace(); } } );
			$bg.find( '.fw-le-fr__close' ).on( 'click', function () { self.closeFindReplace(); } );
			this._frEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closeFindReplace(); } };
			document.addEventListener( 'keydown', this._frEsc, true );
			$find.trigger( 'focus' );
		},
		closeFindReplace: function () {
			if ( this.$.fr ) { this.$.fr.remove(); this.$.fr = null; }
			if ( this._frEsc ) { document.removeEventListener( 'keydown', this._frEsc, true ); this._frEsc = null; }
		},
		/** A global shortcut the frame forwarded (focus was inside the iframe). */
		handleForwardedShortcut: function ( p ) {
			if ( ! p ) { return; }
			switch ( p.key ) {
				case 'k': this.toggleCommandPalette(); break;
				case 's': this.onSave(); break;
				case 'z': if ( p.shift ) { this.redo(); } else { this.undo(); } break;
				case 'y': this.redo(); break;
				case '?': if ( ! this.$.cmdk ) { this.toggleShortcuts(); } break;
				case 'nudge-up': this.nudgeItem( -1 ); break;
				case 'nudge-down': this.nudgeItem( 1 ); break;
			}
		},

		/* ---- canvas zoom ----------------------------------------------- */
		buildZoomControl: function () {
			var self = this;
			this.zoom = 1;
			var $z = this.$.zoom = $(
				'<div class="fw-le-zoom" role="group" aria-label="Zoom">' +
					'<button type="button" class="fw-le-zoom__btn fw-le-zoom__out" title="Zoom out" aria-label="Zoom out">\u2212</button>' +
					'<button type="button" class="fw-le-zoom__level" title="Reset zoom">100%</button>' +
					'<button type="button" class="fw-le-zoom__btn fw-le-zoom__in" title="Zoom in" aria-label="Zoom in">+</button>' +
				'</div>'
			);
			var $devices = $( '#fw-le-devices' );
			if ( $devices.length ) { $z.insertAfter( $devices ); } else { $z.appendTo( '#fw-le-toolbar' ); }
			$z.find( '.fw-le-zoom__out' ).on( 'click', function () { self.zoomBy( -1 ); } );
			$z.find( '.fw-le-zoom__in' ).on( 'click', function () { self.zoomBy( 1 ); } );
			$z.find( '.fw-le-zoom__level' ).on( 'click', function () { self.setZoom( 1 ); } );
		},

		_zoomSteps: [ 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5 ],

		/** Scale the canvas via CSS `zoom` (Chromium keeps hit-testing correct, so
		 *  selection + drag still work through the scale). */
		setZoom: function ( z ) {
			z = Math.max( 0.25, Math.min( 1.5, z ) );
			this.zoom = z;
			if ( this.$.frame && this.$.frame.length ) { this.$.frame.css( 'zoom', z ); }
			if ( this.$.zoom ) { this.$.zoom.find( '.fw-le-zoom__level' ).text( Math.round( z * 100 ) + '%' ); }
		},
		zoomBy: function ( dir ) {
			var steps = this._zoomSteps, cur = this.zoom || 1, i = 0;
			for ( var s = 0; s < steps.length; s++ ) { if ( Math.abs( steps[ s ] - cur ) < Math.abs( steps[ i ] - cur ) ) { i = s; } }
			i = Math.max( 0, Math.min( steps.length - 1, i + ( dir > 0 ? 1 : -1 ) ) );
			this.setZoom( steps[ i ] );
		},
		resetZoom: function () { this.setZoom( 1 ); },
		fitZoom: function () {
			var canvas = document.getElementById( 'fw-le-canvas' ), frame = this.$.frame && this.$.frame[ 0 ];
			if ( ! canvas || ! frame ) { return; }
			frame.style.zoom = 1;
			var natural = frame.offsetWidth, avail = canvas.clientWidth - 32;
			this.setZoom( natural > 0 ? Math.min( 1, avail / natural ) : 1 );
		},
		/* ---- page check (lightweight, self-contained lint) ------------- */

		/** Scan the model for common issues: placeholder "#" links and content
		 *  elements left with no visible text. Returns [{ id, label, path, msg }]. */
		scanPageIssues: function () {
			var self = this, issues = [];
			Object.keys( this.index ).forEach( function ( id ) {
				var node = self.index[ id ].node; if ( ! node || ! node.atts ) { return; }
				var atts = node.atts, tag = tagFor( node );
				var chain = [], cur = id, g = 0;
				while ( cur && self.index[ cur ] && g++ < 30 ) { chain.unshift( labelFor( self.index[ cur ].node ) ); cur = self.index[ cur ].parentId; }
				var entry = { id: id, label: labelFor( node ), path: chain.slice( 0, -1 ).join( ' \u203a ' ) };
				function add( msg ) { issues.push( { id: entry.id, label: entry.label, path: entry.path, msg: msg } ); }
				[ 'link', 'url', 'href' ].forEach( function ( k ) {
					var v = atts[ k ];
					if ( typeof v === 'string' && v.trim() === '#' ) { add( 'Links to # (placeholder)' ); }
				} );
				var ck = ( self._contentKeys && self._contentKeys[ tag ] ) || [];
				if ( ck.length && TEXT_PRIMARY[ tag ] ) {
					var hasText = ck.some( function ( k ) {
						var v = atts[ k ];
						return typeof v === 'string' && v.replace( /<[^>]*>/g, '' ).trim() !== '';
					} );
					if ( ! hasText ) { add( 'No text set' ); }
				}
			} );
			return issues;
		},

		openPageCheck: function () {
			if ( this.$.pc ) { return; }
			var self = this;
			var $bg = this.$.pc = $(
				'<div class="fw-le-pc-backdrop">' +
					'<div class="fw-le-pc" role="dialog" aria-modal="true">' +
						'<div class="fw-le-pc__head"><strong>Page check</strong>' +
							'<button type="button" class="fw-le-pc__close" aria-label="Close">&times;</button></div>' +
						'<div class="fw-le-pc__body"><div class="fw-le-pc__ok">Scanning\u2026</div></div>' +
					'</div>' +
				'</div>'
			).appendTo( 'body' );
			var $body = $bg.find( '.fw-le-pc__body' );
			this.prepFindReplace( function () {
				var issues = self.scanPageIssues();
				if ( ! issues.length ) { $body.html( '<div class="fw-le-pc__ok">\u2713 No issues found</div>' ); return; }
				var html = issues.map( function ( it ) {
					return '<div class="fw-le-pc__row" data-id="' + escHtml( it.id ) + '">' +
						'<span class="fw-le-pc__msg">' + escHtml( it.msg ) + '</span>' +
						'<span class="fw-le-pc__where"><b>' + escHtml( it.label ) + '</b>' + ( it.path ? ' \u00b7 ' + escHtml( it.path ) : '' ) + '</span>' +
					'</div>';
				} ).join( '' );
				$body.html( html );
			} );
			$body.on( 'click', '.fw-le-pc__row', function () {
				var id = $( this ).attr( 'data-id' );
				self.closePageCheck();
				self.jumpToItem( id );
			} );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closePageCheck(); } } );
			$bg.find( '.fw-le-pc__close' ).on( 'click', function () { self.closePageCheck(); } );
			this._pcEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closePageCheck(); } };
			document.addEventListener( 'keydown', this._pcEsc, true );
		},
		closePageCheck: function () {
			if ( this.$.pc ) { this.$.pc.remove(); this.$.pc = null; }
			if ( this._pcEsc ) { document.removeEventListener( 'keydown', this._pcEsc, true ); this._pcEsc = null; }
		},
		/* ---- quick spacing editor (margin / padding popover) ----------- */
		openSpacingEditor: function ( id ) {
			id = id || this.selectedId;
			var node = id && this.nodeOf( id );
			if ( ! node ) { notify( 'Select an element first.', 'warning' ); return; }
			if ( this.$.sp ) { this.closeSpacingEditor(); }
			var self = this;
			if ( ! node.atts ) { node.atts = {}; }
			var sp = node.atts.spacing;
			if ( ! sp || typeof sp !== 'object' ) { sp = { margin: {}, padding: {} }; }
			sp.margin = sp.margin || {}; sp.padding = sp.padding || {};
			function inp( group, side ) {
				return '<input type="text" class="fw-le-sp__in" data-g="' + group + '" data-s="' + side + '" value="' + escHtml( sp[ group ][ side ] || '' ) + '" placeholder="' + side.charAt( 0 ).toUpperCase() + '" aria-label="' + group + ' ' + side + '" />';
			}
			function rowHtml( group, label ) {
				return '<div class="fw-le-sp__row"><span class="fw-le-sp__lbl">' + label + '</span>' +
					inp( group, 'top' ) + inp( group, 'right' ) + inp( group, 'bottom' ) + inp( group, 'left' ) + '</div>';
			}
			var $bg = this.$.sp = $(
				'<div class="fw-le-sp-backdrop"><div class="fw-le-sp" role="dialog" aria-modal="true">' +
					'<div class="fw-le-sp__head"><strong>Spacing \u00b7 ' + escHtml( labelFor( node ) ) + '</strong>' +
						'<button type="button" class="fw-le-sp__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-sp__body">' +
						'<div class="fw-le-sp__hint">Top \u00b7 Right \u00b7 Bottom \u00b7 Left \u2014 e.g. 20px, 1rem</div>' +
						rowHtml( 'margin', 'Margin' ) + rowHtml( 'padding', 'Padding' ) +
					'</div>' +
				'</div></div>'
			).appendTo( 'body' );
			var timer = null, pre = this.snapshot(), rec = false;
			$bg.on( 'input', '.fw-le-sp__in', function () {
				if ( ! rec ) { self.recordHistory( pre ); rec = true; }
				sp[ this.getAttribute( 'data-g' ) ][ this.getAttribute( 'data-s' ) ] = this.value;
				node.atts.spacing = sp;
				self.markDirty();
				clearTimeout( timer );
				timer = setTimeout( function () { self.syncFrameModel(); self.renderItem( id ); }, 300 );
			} );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closeSpacingEditor(); } } );
			$bg.find( '.fw-le-sp__close' ).on( 'click', function () { self.closeSpacingEditor(); } );
			this._spEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closeSpacingEditor(); } };
			document.addEventListener( 'keydown', this._spEsc, true );
			$bg.find( '.fw-le-sp__in' ).first().trigger( 'focus' );
		},
		closeSpacingEditor: function () {
			if ( this.$.sp ) { this.$.sp.remove(); this.$.sp = null; }
			if ( this._spEsc ) { document.removeEventListener( 'keydown', this._spEsc, true ); this._spEsc = null; }
		},
		/** Show a contrast-check result (from the frame) as a toast. */
		showContrastResult: function ( r ) {
			if ( ! r || r.error ) { notify( 'Select a text element first.', 'warning' ); return; }
			var verdict = r.aa ? 'passes AA' : ( r.aaLarge ? 'passes AA for large text only' : 'fails AA' );
			notify( 'Contrast ' + r.ratio + ':1 — ' + verdict + '  (text ' + r.fg + ' on ' + r.bg + ')', r.aa ? 'success' : 'warning' );
		},

		/* ---- element notes (saved with the page in atts._le_note) ------ */
		openNote: function ( id ) {
			id = id || this.selectedId;
			var node = id && this.nodeOf( id );
			if ( ! node ) { notify( 'Select an element first.', 'warning' ); return; }
			if ( this.$.note ) { this.closeNote(); }
			var self = this;
			var $bg = this.$.note = $(
				'<div class="fw-le-note-backdrop"><div class="fw-le-note" role="dialog" aria-modal="true">' +
					'<div class="fw-le-note__head"><strong>Note · ' + escHtml( labelFor( node ) ) + '</strong>' +
						'<button type="button" class="fw-le-note__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-note__body">' +
						'<textarea class="fw-le-note__ta" rows="4" placeholder="A note for reviewers / handoff…"></textarea>' +
						'<div class="fw-le-note__foot"><span class="fw-le-note__hint">Saved with the page.</span>' +
							'<button type="button" class="fw-le-note__save">Save note</button></div>' +
					'</div></div></div>'
			).appendTo( 'body' );
			$bg.find( '.fw-le-note__ta' ).val( ( node.atts && node.atts._le_note ) || '' );
			$bg.find( '.fw-le-note__save' ).on( 'click', function () {
				var v = $.trim( $bg.find( '.fw-le-note__ta' ).val() );
				if ( ! node.atts ) { node.atts = {}; }
				self.recordHistory();
				if ( v ) { node.atts._le_note = v; } else { delete node.atts._le_note; }
				self.markDirty(); self.syncFrameModel(); self.refreshNavigator();
				self.closeNote();
			} );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closeNote(); } } );
			$bg.find( '.fw-le-note__close' ).on( 'click', function () { self.closeNote(); } );
			this._noteEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closeNote(); } };
			document.addEventListener( 'keydown', this._noteEsc, true );
			$bg.find( '.fw-le-note__ta' ).trigger( 'focus' );
		},
		closeNote: function () {
			if ( this.$.note ) { this.$.note.remove(); this.$.note = null; }
			if ( this._noteEsc ) { document.removeEventListener( 'keydown', this._noteEsc, true ); this._noteEsc = null; }
		},

		/* ---- nudge reorder (Alt + up/down) ----------------------------- */
		nudgeItem: function ( dir ) {
			var id = this.selectedId, entry = id && this.index[ id ];
			if ( ! entry ) { return; }
			var arr = entry.siblings, parentId = entry.parentId;
			var i = arr.indexOf( entry.node ), j = i + ( dir < 0 ? -1 : 1 );
			if ( i < 0 || j < 0 || j >= arr.length ) { return; }
			this.recordHistory();
			arr.splice( j, 0, arr.splice( i, 1 )[ 0 ] );
			this.rebuildIndex(); this.markDirty(); this.syncFrameModel();
			if ( parentId && this.index[ parentId ] ) { this.renderItem( parentId ); } else { this.renderPageToCanvas(); }
			this.refreshNavigator();
			this.toFrame( 'select-item', { id: id, scroll: true } );
		},

		/* ---- distraction-free mode ------------------------------------- */
		toggleZen: function () {
			var on = ! document.body.classList.contains( 'fw-le-zen' );
			document.body.classList.toggle( 'fw-le-zen', on );
			if ( on && ! this.$.zenExit ) {
				var self = this;
				this.$.zenExit = $( '<button type="button" class="fw-le-zen-exit">Exit distraction-free \u00b7 Esc</button>' ).appendTo( 'body' );
				this.$.zenExit.on( 'click', function () { self.toggleZen(); } );
			} else if ( ! on && this.$.zenExit ) {
				this.$.zenExit.remove(); this.$.zenExit = null;
			}
		},

		/* ---- copy / paste element as JSON ------------------------------ */
		copyElementJson: function ( id ) {
			var node = this.nodeOf( id || this.selectedId );
			if ( ! node ) { notify( 'Select an element first.', 'warning' ); return; }
			var json = JSON.stringify( node );
			var self = this;
			function done() { self.setStatus( 'ready', 'Copied JSON' ); }
			if ( navigator.clipboard && navigator.clipboard.writeText ) {
				navigator.clipboard.writeText( json ).then( done, function () { self.copyJsonFallback( json ); } );
			} else { this.copyJsonFallback( json ); }
		},
		copyJsonFallback: function ( text ) {
			var ta = document.createElement( 'textarea' );
			ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
			document.body.appendChild( ta ); ta.select();
			try { document.execCommand( 'copy' ); this.setStatus( 'ready', 'Copied JSON' ); } catch ( e ) {}
			document.body.removeChild( ta );
		},
		openPasteJson: function () {
			if ( this.$.pj ) { return; }
			var self = this;
			var $bg = this.$.pj = $(
				'<div class="fw-le-pj-backdrop"><div class="fw-le-pj" role="dialog" aria-modal="true">' +
					'<div class="fw-le-pj__head"><strong>Paste element JSON</strong>' +
						'<button type="button" class="fw-le-pj__close" aria-label="Close">&times;</button></div>' +
					'<div class="fw-le-pj__body">' +
						'<textarea class="fw-le-pj__ta" rows="7" placeholder="Paste an element\u2019s JSON here\u2026" aria-label="Element JSON"></textarea>' +
						'<div class="fw-le-pj__foot"><span class="fw-le-pj__msg"></span>' +
							'<button type="button" class="fw-le-pj__insert">Insert</button></div>' +
					'</div></div></div>'
			).appendTo( 'body' );
			$bg.find( '.fw-le-pj__insert' ).on( 'click', function () {
				var text = $.trim( $bg.find( '.fw-le-pj__ta' ).val() );
				if ( ! text ) { return; }
				var node;
				try { node = JSON.parse( text ); } catch ( e ) { $bg.find( '.fw-le-pj__msg' ).text( 'Not valid JSON.' ); return; }
				if ( ! node || typeof node !== 'object' || ! ( node.type || node.shortcode ) ) { $bg.find( '.fw-le-pj__msg' ).text( 'That is not an element.' ); return; }
				self.closePasteJson();
				self.insertJsonNode( node );
			} );
			$bg.on( 'mousedown', function ( e ) { if ( e.target === $bg[ 0 ] ) { self.closePasteJson(); } } );
			$bg.find( '.fw-le-pj__close' ).on( 'click', function () { self.closePasteJson(); } );
			this._pjEsc = function ( e ) { if ( e.key === 'Escape' ) { self.closePasteJson(); } };
			document.addEventListener( 'keydown', this._pjEsc, true );
			$bg.find( '.fw-le-pj__ta' ).trigger( 'focus' );
		},
		closePasteJson: function () {
			if ( this.$.pj ) { this.$.pj.remove(); this.$.pj = null; }
			if ( this._pjEsc ) { document.removeEventListener( 'keydown', this._pjEsc, true ); this._pjEsc = null; }
		},

		/** Insert a JSON node (fresh ids) right after the selected item — as a
		 *  sibling in whatever container holds it (column, flexbox, block, or the
		 *  page root), so it works regardless of the layout model. */
		insertJsonNode: function ( raw ) {
			var node = this.cloneWithNewIds( raw );
			var id = ( node.atts && node.atts.unique_id ) || node.unique_id;
			var entry = this.selectedId && this.index[ this.selectedId ];
			this.recordHistory();
			var parentId = null;
			if ( entry ) {
				var arr = entry.siblings, i = arr.indexOf( entry.node );
				arr.splice( i >= 0 ? i + 1 : arr.length, 0, node );
				parentId = entry.parentId;
			} else {
				this.model.push( node );
			}
			this.rebuildIndex(); this.markDirty(); this.syncFrameModel();
			if ( parentId && this.index[ parentId ] ) { this.renderItem( parentId ); } else { this.renderPageToCanvas(); }
			this.refreshNavigator();
			this.toFrame( 'select-item', { id: id, scroll: true } );
		},
		markDirty: function () {
			this.dirty = true;
			this.$.save.prop( 'disabled', false );
			this.setStatus( 'unsaved', ( cfg.l10n && cfg.l10n.unsaved ) || 'Unsaved changes' );
		},

		onSave: function () {
			if ( ! this.dirty || this.saving ) { return; }
			this.saving = true;
			this.$.save.prop( 'disabled', true );
			this.setStatus( 'saving', ( cfg.l10n && cfg.l10n.saving ) || 'Saving…' );

			var self = this;
			var savedJson = JSON.stringify( this.model );
			// Anything else saved with the page (the Animate workspace's page timelines): one Save for both.
			var data = { json: savedJson };
			$.each( this.saveExtras || [], function ( i, fn ) { $.extend( data, fn() || {} ); } );
			this.ajax( cfg.actions.save, data, function ( resp ) {
				self.saving = false;
				if ( resp && resp.success ) {
					self.dirty = false;
					$.each( self.afterSaveHooks || [], function ( i, fn ) { fn( resp ); } );
					// The server cleared the recovery autosave; align our baseline so a
					// fresh backup only fires after the NEXT change.
					self.lastAutosaveJson = savedJson;
					self.log( 'saved' );
					self.setStatus( 'ready', ( cfg.l10n && cfg.l10n.saved ) || 'Saved' );
					// A save adds a revision — refresh the History panel if it's open.
					if ( $( 'body' ).hasClass( 'fw-le-history-open' ) ) { self.refreshHistory(); }
				} else {
					window.console && console.error( '[fw-le-shell] save failed', resp );
					self.$.save.prop( 'disabled', false );
					self.setStatus( 'unsaved', ( cfg.l10n && cfg.l10n.saveError ) || 'Save failed' );
				}
			} );
		},

		/** Open the live page in a new tab. Shows the saved version — if there are
		 *  unsaved edits, Save first to see them on the page. */
		onPreview: function () {
			window.open( cfg.exitUrl || '/', '_blank', 'noopener' );
		},

		/* ---- Edit / Preview modes -------------------------------------------------
		 * Edit: the editing canvas (selection, inline editing, drag); motion is held still so things
		 * are easy to pick. Preview: the canvas reloads as the page a VISITOR sees — every animation,
		 * scroll effect and hover running — built from the current model, unsaved changes included.
		 * The model is POSTed (json + nonce) into the iframe at cfg.previewUrl; the server swaps it in
		 * as the page content (FW_Extension_Live_Editor::_filter_motion_preview_content). Back in
		 * Edit, the editing canvas reloads and, if there are unsaved changes, is re-rendered from the
		 * model (onFrameReady). Editing panels are dimmed while previewing. */
		mode: 'edit',
		setMode: function ( mode ) {
			mode = mode === 'preview' ? 'preview' : 'edit';
			this.closeReplay();
			if ( mode === this.mode && mode === 'edit' ) { return; }
			this.mode = mode;
			$( '#fw-le-modes .fw-le-mode' ).each( function () {
				var on = this.getAttribute( 'data-mode' ) === mode;
				$( this ).toggleClass( 'is-active', on ).attr( 'aria-pressed', on ? 'true' : 'false' );
			} );
			$( 'body' ).toggleClass( 'fw-le-mode-preview', mode === 'preview' );
			if ( mode === 'preview' ) {
				$( 'body' ).removeClass( 'fw-le-panel-open' );
				this.showPreviewNote( true );
				this.frameReady = false;                    // the Preview canvas has no editor bridge
				this.postPreview();
				this.setStatus( 'ready', ( cfg.l10n && cfg.l10n.previewing ) || 'Previewing' );
			} else {
				this.showPreviewNote( false );
				this.playId = null;
				this.returningFromPreview = true;
				this.setStatus( 'connecting', ( cfg.l10n && cfg.l10n.connecting ) || 'Connecting…' );
				this.$.frame.attr( 'src', cfg.frameUrl );   // reload the editing canvas
			}
		},
		/** POST the current model into the canvas iframe as a Preview request. Re-running it while in
		 *  Preview (e.g. clicking Preview again) replays the page from the top. */
		postPreview: function () {
			if ( ! cfg.previewUrl ) { return; }
			var $f = $( '#fw-le-preview-form' );
			if ( ! $f.length ) {
				$f = $( '<form id="fw-le-preview-form" method="post" target="fw-le-frame" style="display:none">' +
					'<input type="hidden" name="json"><input type="hidden" name="nonce"><input type="hidden" name="focus"><input type="hidden" name="scroll_tools"></form>' ).appendTo( 'body' );
			}
			$f.attr( 'action', cfg.previewUrl );
			$f.find( '[name="json"]' ).val( JSON.stringify( this.model ) );
			$f.find( '[name="nonce"]' ).val( cfg.nonce );
			$f.find( '[name="focus"]' ).val( this.playId || '' );
			$f.find( '[name="scroll_tools"]' ).val( this.scrollTools ? '1' : '' ); // Animate › Scroll tools (A5)
			$f[ 0 ].submit();
		},
		/** Play the selected element: Preview, scrolled to it, so its entrance / scroll / hover motion plays
		 *  there (the server marks it data-fw-le-focus). Back to Edit returns to it, still selected. */
		playSelected: function () {
			if ( ! this.selectedId ) { return; }
			// In Edit, replay it right where it is (no switch to Preview); "Full preview" in the note does that.
			if ( this.mode === 'edit' && cfg.replayUrl && this.replayInPlace() ) { return; }
			this.playFullPreview();
		},
		playFullPreview: function () {
			if ( ! this.selectedId ) { return; }
			this.closeReplay();
			this.playId = this.lastPlayId = this.selectedId;
			if ( this.mode === 'preview' ) { this.postPreview(); this.showPreviewNote( true ); return; }
			this.setMode( 'preview' );
		},

		/* ---- Replay in place (Play while in Edit) ------------------------------------------------------
		 * The Edit canvas holds motion still, and the modules start once per page, so rather than restart
		 * thirty runtimes, the selected element's top-level SECTION is rendered on its own as a visitor sees
		 * it (?fw-le-motion-preview=replay, the unsaved model, POSTed) into a second iframe laid exactly over
		 * the Edit canvas and clipped to that section's rectangle. The server pads the section a screen and
		 * more below the top, so nothing in it is "in view" until the shell scrolls it to the same spot it has
		 * on the Edit canvas; only then does it show, and its entrance, Motion Gallery, hover and loop effects
		 * start through their own code. Scrolling, Esc, Done or a click outside closes it. */
		replayInPlace: function () {
			var fwin, fdoc;
			try { fwin = this.$.frame[ 0 ].contentWindow; fdoc = fwin.document; } catch ( e ) { return false; }
			var el = fdoc && fdoc.querySelector( '[data-fw-item-id="' + this.selectedId + '"]' );
			if ( ! el ) { return false; }
			var sec = el, p = el.parentElement;
			while ( p && p !== fdoc.body ) {
				if ( p.hasAttribute( 'data-fw-item-id' ) ) { sec = p; }
				p = p.parentElement;
			}
			// Centre the element first, where a visitor's scroll would bring it: a replay of something off-screen
			// shows nothing, and an element with an Exit enters only once its middle reaches the centre band.
			var er = el.getBoundingClientRect(), vh = fwin.innerHeight || 800;
			if ( Math.abs( er.top + er.height / 2 - vh / 2 ) > 8 ) {
				var to = Math.max( 0, er.top + fwin.pageYOffset - Math.max( 40, ( vh - Math.min( er.height, vh ) ) / 2 ) );
				try { fwin.scrollTo( { top: to, behavior: 'instant' } ); } catch ( e ) { fwin.scrollTo( 0, to ); }
			}
			this.closeReplay();
			this.replay = { id: this.selectedId, sec: sec, fwin: fwin, scrollY: fwin.pageYOffset };
			var frame = this.$.frame[ 0 ], canvas = document.getElementById( 'fw-le-canvas' );
			var cr = canvas.getBoundingClientRect(), fr = frame.getBoundingClientRect();
			var $wrap = $( '<div id="fw-le-replay" class="fw-le-replay is-loading"><iframe name="fw-le-replay-frame" title="Replay"></iframe></div>' ).css( {
				left:   fr.left - cr.left + canvas.scrollLeft - canvas.clientLeft,
				top:    fr.top - cr.top + canvas.scrollTop - canvas.clientTop,
				width:  fr.width,
				height: fr.height
			} ).appendTo( canvas );
			this.replay.$wrap = $wrap;
			this.clipReplay();
			var self = this;
			$wrap.find( 'iframe' ).on( 'load', function () { self.alignReplay( this ); } );
			this.postTo( 'fw-le-replay-frame', cfg.replayUrl, this.selectedId );
			this.showReplayNote( ( cfg.l10n && cfg.l10n.replayLoading ) || 'Loading the replay…' );
			// Scrolling the Edit canvas (or resizing it) moves the section away from the replay: close it.
			// (Watched only once the replay shows: the canvas may still be gliding to the selection before.)
			this.replay.onScroll = function () {
				if ( self.replay && self.replay.scrollY !== null && Math.abs( fwin.pageYOffset - self.replay.scrollY ) > 2 ) { self.closeReplay(); }
			};
			this.replay.scrollY = null;
			fwin.addEventListener( 'scroll', this.replay.onScroll, { passive: true } );
			$( window ).on( 'resize.fwLeReplay', function () { self.closeReplay(); } );
			// Esc closes it, wherever the keyboard focus is (the shell, the Edit canvas or the replay itself).
			this.replay.onKey = function ( e ) { if ( e.key === 'Escape' && self.replay ) { e.stopPropagation(); self.closeReplay(); } };
			window.addEventListener( 'keydown', this.replay.onKey, true );
			try { fwin.addEventListener( 'keydown', this.replay.onKey, true ); } catch ( e ) {}
			return true;
		},
		/** Clip the overlay to the section's visible rectangle on the Edit canvas. */
		clipReplay: function () {
			var r = this.replay;
			if ( ! r ) { return; }
			var s = r.sec.getBoundingClientRect(), h = r.fwin.innerHeight || 800;
			var top = Math.max( 0, Math.min( h, s.top ) ), bot = Math.max( 0, Math.min( h, s.bottom ) );
			r.secTop = s.top;
			r.$wrap.css( 'clip-path', 'inset(' + Math.round( top ) + 'px 0 ' + Math.round( h - bot ) + 'px 0)' );
		},
		/** The replay frame has loaded: scroll its section to the same spot it has on the Edit canvas, hide
		 *  the page's fixed bars (a sticky header would sit over the section), then show it. */
		alignReplay: function ( iframe ) {
			var r = this.replay;
			if ( ! r ) { return; }
			var win, doc;
			try { win = iframe.contentWindow; doc = win.document; } catch ( e ) { return; }
			var root = doc && doc.querySelector( '[data-fw-le-replay-root]' );
			if ( ! root ) { this.closeReplay(); this.playFullPreview(); return; }
			this.clipReplay();                       // where the section sits on the Edit canvas now
			r.scrollY = r.fwin.pageYOffset;
			var sec = root.firstElementChild || root;
			while ( sec && sec.nextElementSibling && ! sec.getBoundingClientRect().height ) { sec = sec.nextElementSibling; }
			var all = doc.body.getElementsByTagName( '*' );
			for ( var i = 0; i < all.length; i++ ) {
				var n = all[ i ];
				if ( root.contains( n ) ) { continue; }
				var pos = win.getComputedStyle( n ).position;
				if ( pos === 'fixed' || pos === 'sticky' ) { n.style.setProperty( 'visibility', 'hidden', 'important' ); }
			}
			var target = sec.getBoundingClientRect().top + win.pageYOffset - r.secTop;
			var max = Math.max( 0, doc.documentElement.scrollHeight - ( win.innerHeight || 0 ) );
			var s = Math.max( 0, Math.min( max, target ) );
			win.scrollTo( 0, s );
			iframe.style.transform = s !== target ? 'translateY(' + Math.round( s - target ) + 'px)' : '';
			var self = this;
			// A wheel over the replay scrolls the Edit canvas instead (and so ends the replay).
			win.addEventListener( 'keydown', r.onKey, true );
			win.addEventListener( 'wheel', function ( e ) {
				var dy = e.deltaY;
				self.closeReplay();
				try { r.fwin.scrollBy( 0, dy ); } catch ( err ) {}
			}, { passive: true } );
			r.$wrap.removeClass( 'is-loading' );
			this.showReplayNote( ( cfg.l10n && cfg.l10n.replayNote ) || 'Playing the selected element in place, with your unsaved changes.' );
		},
		closeReplay: function () {
			var r = this.replay;
			this.replay = null;
			$( '#fw-le-replay-note' ).remove();
			$( window ).off( 'resize.fwLeReplay' );
			if ( ! r ) { return; }
			window.removeEventListener( 'keydown', r.onKey, true );
			try { r.fwin.removeEventListener( 'scroll', r.onScroll ); r.fwin.removeEventListener( 'keydown', r.onKey, true ); } catch ( e ) {}
			if ( r.$wrap ) { r.$wrap.remove(); }
		},
		showReplayNote: function ( txt ) {
			var $n = $( '#fw-le-replay-note' ), self = this;
			if ( ! $n.length ) {
				$n = $( '<div id="fw-le-replay-note" class="fw-le-preview-note fw-le-replay-note" role="status">' +
					'<span class="dashicons dashicons-controls-play"></span>' +
					'<span class="fw-le-preview-note__txt"></span>' +
					'<button type="button" class="fw-le-preview-note__replay">' + ( ( cfg.l10n && cfg.l10n.replay ) || 'Replay' ) + '</button>' +
					'<button type="button" class="fw-le-replay-note__full">' + ( ( cfg.l10n && cfg.l10n.fullPreview ) || 'Full preview' ) + '</button>' +
					'<button type="button" class="fw-le-preview-note__edit">' + ( ( cfg.l10n && cfg.l10n.done ) || 'Done' ) + '</button>' +
				'</div>' ).appendTo( '#fw-le-canvas' )
					.on( 'click', '.fw-le-preview-note__replay', function () { var id = self.replay && self.replay.id; if ( id ) { self.selectedId = id; } self.replayInPlace(); } )
					.on( 'click', '.fw-le-replay-note__full', function () { self.playFullPreview(); } )
					.on( 'click', '.fw-le-preview-note__edit', function () { self.closeReplay(); } );
			}
			$n.find( '.fw-le-preview-note__txt' ).text( txt );
		},
		/* ---- Interactions: "Pick on the page" -------------------------------------------------------------
		 * An Interactions step names its target with a CSS selector. In the Live Editor each selector field gets
		 * a "Pick on the page" button: the options modal steps aside, elements highlight under the pointer, and
		 * the clicked one becomes the target: its CSS ID if it has one, otherwise a short class (ix-xxxxxx) added
		 * to its CSS classes (an ordinary, undoable edit). The step's "Animate" switches to match: this element,
		 * inside it, or on the page. Esc or Cancel leaves everything as it was. */
		initTargetPicker: function () {
			var self = this;
			var addButtons = function () {
				// States card: "Show this state on the canvas" beside each state's name.
				$( 'input.upw-st-name' ).each( function () {
					var $in = $( this );
					if ( $in.next( '.upw-st-show' ).length ) { return; }
					$( '<button type="button" class="button upw-st-show">' + ( ( cfg.l10n && cfg.l10n.showState ) || 'Show this state on the canvas' ) + '</button>' )
						.insertAfter( $in )
						.on( 'click', function ( e ) { e.preventDefault(); self.showStateOnCanvas( $in ); } );
				} );
				$( 'input.upw-ix-selector' ).each( function () {
					var $in = $( this );
					if ( $in.next( '.upw-ix-pick' ).length ) { return; }
					$( '<button type="button" class="button upw-ix-pick">' + ( ( cfg.l10n && cfg.l10n.pickOnPage ) || 'Pick on the page' ) + '</button>' )
						.insertAfter( $in )
						.on( 'click', function ( e ) { e.preventDefault(); self.pickTarget( $in ); } );
				} );
			};
			if ( window.MutationObserver ) {
				var t = null;
				new MutationObserver( function () {
					if ( t ) { return; }
					t = window.setTimeout( function () { t = null; addButtons(); }, 60 );
				} ).observe( document.body, { childList: true, subtree: true } );
			}
		},
		pickTarget: function ( $input ) {
			var self = this, fwin, fdoc;
			try { fwin = this.$.frame[ 0 ].contentWindow; fdoc = fwin.document; } catch ( e ) { return; }
			if ( ! fdoc || this.mode !== 'edit' ) { return; }
			this.closeReplay();
			$( 'body' ).addClass( 'fw-le-ix-picking' );
			var hl = fdoc.createElement( 'div' );
			hl.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #00b295;background:rgba(0,178,149,.08);border-radius:4px;display:none;transition:all .08s ease';
			var tag = fdoc.createElement( 'div' );
			tag.style.cssText = 'position:absolute;left:-2px;top:-24px;background:#00b295;color:#fff;font:600 11px/1 -apple-system,Segoe UI,Roboto,sans-serif;padding:5px 7px;border-radius:4px 4px 0 0;white-space:nowrap';
			hl.appendChild( tag );
			fdoc.body.appendChild( hl );
			var $note = $( '<div id="fw-le-pick-note" class="fw-le-preview-note" role="status"><span class="dashicons dashicons-location"></span>' +
				'<span class="fw-le-preview-note__txt"></span><button type="button" class="fw-le-preview-note__edit">' + ( ( cfg.l10n && cfg.l10n.cancel ) || 'Cancel' ) + '</button></div>' )
				.appendTo( '#fw-le-canvas' );
			$note.find( '.fw-le-preview-note__txt' ).text( ( cfg.l10n && cfg.l10n.pickNote ) || 'Click the element this step should animate. Esc cancels.' );
			var itemOf = function ( n ) { return n && n.closest ? n.closest( '[data-fw-item-id]' ) : null; };
			var over = function ( e ) {
				var it = itemOf( e.target );
				if ( ! it ) { hl.style.display = 'none'; return; }
				var r = it.getBoundingClientRect(), node = self.nodeOf( it.getAttribute( 'data-fw-item-id' ) );
				hl.style.display = 'block';
				hl.style.left = r.left + 'px'; hl.style.top = r.top + 'px'; hl.style.width = r.width + 'px'; hl.style.height = r.height + 'px';
				tag.textContent = node ? labelFor( node ) : '';
				tag.style.top = r.top < 26 ? '0' : '-24px';
			};
			var stop = function ( e ) { e.preventDefault(); e.stopPropagation(); if ( e.stopImmediatePropagation ) { e.stopImmediatePropagation(); } };
			var done = function () {
				fwin.removeEventListener( 'mouseover', over, true );
				[ 'click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick' ].forEach( function ( t ) { fwin.removeEventListener( t, t === 'click' ? onClick : stop, true ); } );
				fwin.removeEventListener( 'keydown', onKey, true );
				window.removeEventListener( 'keydown', onKey, true );
				if ( hl.parentNode ) { hl.parentNode.removeChild( hl ); }
				$note.remove();
				$( 'body' ).removeClass( 'fw-le-ix-picking' );
			};
			var onKey = function ( e ) { if ( e.key === 'Escape' ) { stop( e ); done(); } };
			var onClick = function ( e ) {
				stop( e );
				var it = itemOf( e.target );
				if ( ! it ) { return; }
				done();
				self.applyPickedTarget( $input, it.getAttribute( 'data-fw-item-id' ), it, fdoc );
			};
			fwin.addEventListener( 'mouseover', over, true );
			[ 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick' ].forEach( function ( t ) { fwin.addEventListener( t, stop, true ); } );
			fwin.addEventListener( 'click', onClick, true );
			fwin.addEventListener( 'keydown', onKey, true );
			window.addEventListener( 'keydown', onKey, true );
			$note.on( 'click', '.fw-le-preview-note__edit', function () { done(); } );
		},
		/**
		 * Interactions / States preview helpers (Animation Engine 5a / 6a), the same maths as the runtime
		 * (animation-engine/modules/interactions/static/js/upw-interactions.js): a saved easing key as CSS, a step /
		 * state's raw option values as the runtime's compact shape, and the Web Animations for one target.
		 */
		ixEase: function ( key ) {
			var map = cfg.easeCss || {};
			key = String( key || '' );
			var css = map[ key ] || ( key.indexOf( 'cubic-bezier(' ) === 0 ? key : '' ) || map.out || 'cubic-bezier(.22,1,.36,1)';
			var ok = !! ( window.CSS && CSS.supports && CSS.supports( 'transition-timing-function', 'linear(0, 1)' ) );
			if ( ok || css.indexOf( 'linear(' ) !== 0 ) { return css; }
			return css.split( ',' ).some( function ( v ) { return parseFloat( v.replace( 'linear(', '' ) ) > 1.001; } ) ? 'cubic-bezier(.34,1.56,.64,1)' : 'cubic-bezier(.22,1,.36,1)';
		},
		/** num( key, def ) reads a number, txt( key ) a string, moreOn = "More properties" is On. */
		ixCompact: function ( num, txt, moreOn ) {
			var s = { x: num( 'x', 0 ), y: num( 'y', 0 ), sc: num( 'scale', 1 ), r: num( 'rotate', 0 ), op: num( 'opacity', 1 ), bl: num( 'blur', 0 ) };
			if ( ! moreOn ) { return s; }
			var cl = function ( v, a, b ) { return Math.max( a, Math.min( b, v ) ); };
			[ [ 'wd', 'width', 1600 ], [ 'h', 'height', 1200 ], [ 'rad', 'radius', 300 ] ].forEach( function ( d ) { var v = cl( num( d[ 1 ], 0 ), 0, d[ 2 ] ); if ( v > 0 ) { s[ d[ 0 ] ] = v; } } );
			[ [ 'skx', 'skew_x', 60 ], [ 'sky', 'skew_y', 60 ], [ 'rx', 'rotate_x', 180 ], [ 'ry', 'rotate_y', 180 ] ].forEach( function ( d ) { var v = cl( num( d[ 1 ], 0 ), -d[ 2 ], d[ 2 ] ); if ( v ) { s[ d[ 0 ] ] = v; } } );
			[ [ 'bg', 'background' ], [ 'fg', 'color' ], [ 'bc', 'border_color' ] ].forEach( function ( d ) { var c = String( txt( d[ 1 ] ) || '' ).trim(); if ( c ) { s[ d[ 0 ] ] = c; } } );
			[ [ 'br', 'brightness' ], [ 'ct', 'contrast' ], [ 'sa', 'saturate' ] ].forEach( function ( d ) { var v = cl( num( d[ 1 ], 100 ), 0, 300 ); if ( Math.abs( v - 100 ) > 0.01 ) { s[ d[ 0 ] ] = v; } } );
			var gs = cl( num( 'grayscale', 0 ), 0, 100 );
			if ( gs > 0 ) { s.gs = gs; }
			var side = { left: 'l', right: 'r', top: 't', bottom: 'b', circle: 'c' }[ txt( 'clip' ) ], ca = cl( num( 'clip_amount', 100 ), 0, 100 );
			if ( side && ca > 0 ) { s.cs = side; s.ca = ca; }
			return s;
		},
		/** The Web Animations for one target (paused at 0), like the runtime's animate(). */
		ixAnimate: function ( node, s, from, timing ) {
			var out = [], k = {}, f = [], t = [];
			if ( s.x || s.y ) { k.translate = ( s.x || 0 ) + 'px ' + ( s.y || 0 ) + 'px'; }
			if ( s.sc !== 1 ) { k.scale = String( s.sc ); }
			if ( s.r ) { k.rotate = s.r + 'deg'; }
			if ( s.op !== 1 ) { k.opacity = String( s.op ); }
			if ( s.wd ) { k.width = s.wd + 'px'; }
			if ( s.h ) { k.height = s.h + 'px'; }
			if ( s.rad ) { k.borderRadius = s.rad + 'px'; }
			if ( s.bg ) { k.backgroundColor = s.bg; }
			if ( s.fg ) { k.color = s.fg; }
			if ( s.bc ) { k.borderColor = s.bc; }
			if ( s.bl ) { f.push( 'blur(' + s.bl + 'px)' ); }
			if ( s.br !== undefined ) { f.push( 'brightness(' + s.br / 100 + ')' ); }
			if ( s.ct !== undefined ) { f.push( 'contrast(' + s.ct / 100 + ')' ); }
			if ( s.sa !== undefined ) { f.push( 'saturate(' + s.sa / 100 + ')' ); }
			if ( s.gs ) { f.push( 'grayscale(' + s.gs / 100 + ')' ); }
			if ( f.length ) { k.filter = f.join( ' ' ); }
			if ( s.rx || s.ry ) { t.push( 'perspective(900px)' ); }
			if ( s.rx ) { t.push( 'rotateX(' + s.rx + 'deg)' ); }
			if ( s.ry ) { t.push( 'rotateY(' + s.ry + 'deg)' ); }
			if ( s.skx || s.sky ) { t.push( 'skew(' + ( s.skx || 0 ) + 'deg, ' + ( s.sky || 0 ) + 'deg)' ); }
			var clip = null;
			if ( s.cs && s.ca ) {
				if ( s.cs === 'c' ) { clip = [ 'circle(100% at 50% 50%)', 'circle(' + ( 100 - s.ca ) + '% at 50% 50%)' ]; } else {
					var v = [ -30, -30, -30, -30 ];
					v[ { t: 0, r: 1, b: 2, l: 3 }[ s.cs ] ] = -30 + 130 * s.ca / 100;
					clip = [ 'inset(-30% -30% -30% -30%)', 'inset(' + v.join( '% ' ) + '%)' ];
				}
			}
			var one = function ( kf, extra ) {
				try { var x = node.animate( kf, extra ? Object.assign( {}, timing, extra ) : timing ); x.pause(); x.currentTime = 0; out.push( x ); } catch ( e ) {}
			};
			if ( Object.keys( k ).length ) { one( [ Object.assign( { offset: from ? 0 : 1 }, k ) ] ); }
			if ( t.length ) { one( [ { offset: from ? 0 : 1, transform: t.join( ' ' ) } ], { composite: 'add' } ); }
			if ( clip ) { one( from ? [ { clipPath: clip[ 1 ] }, { clipPath: clip[ 0 ] } ] : [ { clipPath: clip[ 0 ] }, { clipPath: clip[ 1 ] } ] ); }
			return out;
		},

		/**
		 * States card: show the state being edited on the canvas. The options window steps aside, the element
		 * is centred and animated from its normal look to the state's values (with its upw-is-<name> class), read
		 * straight from the unsaved fields. "Play again" repeats it; "Back to the options" puts everything back.
		 */
		showStateOnCanvas: function ( $nameInput ) {
			var self = this, fwin, fdoc;
			try { fwin = this.$.frame[ 0 ].contentWindow; fdoc = fwin.document; } catch ( e ) { return; }
			var el = this.modalItemId && fdoc ? fdoc.querySelector( '[data-fw-item-id="' + this.modalItemId + '"]' ) : null;
			if ( ! el || ! el.animate || this.mode !== 'edit' ) { return; }
			var name = String( $nameInput.val() || '' ).toLowerCase().replace( /[^a-z0-9]+/g, '-' ).replace( /^-+|-+$/g, '' );
			if ( ! name ) { notify( ( cfg.l10n && cfg.l10n.stateNeedsName ) || 'Give the state a name first.', 'warning' ); return; }
			var $box = $nameInput.parent();
			while ( $box.length && ! $box.is( 'body' ) && ! $box.find( '[name$="[duration]"]' ).length ) { $box = $box.parent(); }
			var num = function ( k, def ) { var v = parseFloat( $box.find( '[name$="[' + k + ']"]' ).first().val() ); return isNaN( v ) ? def : v; };
			var txt = function ( k ) { return $box.find( '[name$="[' + k + ']"]' ).first().val(); };
			var moreOn = $box.find( '[name$="[more][mode]"]' ).first().val() === 'on';
			var comp = this.ixCompact( num, txt, moreOn );
			var ease = this.ixEase( $box.find( '[name$="[ease]"]' ).first().val() );
			var dur = Math.max( 0, num( 'duration', 0.4 ) ) * 1000;
			var extra = String( $box.find( 'input[name$="[class]"]' ).first().val() || '' ).split( /\s+/ ).filter( function ( c ) { return /^[A-Za-z0-9_-]+$/.test( c ); } );
			var classes = [ 'upw-is-' + name ].concat( extra );
			var anim = [];
			var stop = function () { anim.forEach( function ( a ) { try { a.cancel(); } catch ( e ) {} } ); anim = []; };
			var run = function () {
				stop();
				classes.forEach( function ( c ) { el.classList.remove( c ); } );
				void el.offsetWidth;
				classes.forEach( function ( c ) { el.classList.add( c ); } );
				anim = self.ixAnimate( el, comp, false, { duration: Math.max( dur, 1 ), easing: ease, fill: 'forwards', delay: 250 } );
				anim.forEach( function ( a ) { a.play(); } );
			};
			var done = function () {
				stop();
				classes.forEach( function ( c ) { el.classList.remove( c ); } );
				$note.remove();
				$( 'body' ).removeClass( 'fw-le-ix-picking' );
				window.removeEventListener( 'keydown', onKey, true );
			};
			var onKey = function ( e ) { if ( e.key === 'Escape' ) { e.preventDefault(); e.stopPropagation(); done(); } };
			this.closeReplay();
			$( 'body' ).addClass( 'fw-le-ix-picking' );
			var er = el.getBoundingClientRect(), vh = fwin.innerHeight || 800;
			try { fwin.scrollTo( { top: Math.max( 0, er.top + fwin.pageYOffset - Math.max( 40, ( vh - Math.min( er.height, vh ) ) / 2 ) ), behavior: 'instant' } ); } catch ( e ) {}
			var $note = $( '<div id="fw-le-pick-note" class="fw-le-preview-note" role="status"><span class="dashicons dashicons-visibility"></span>' +
				'<span class="fw-le-preview-note__txt"></span>' +
				'<button type="button" class="fw-le-preview-note__replay">' + ( ( cfg.l10n && cfg.l10n.playAgain ) || 'Play again' ) + '</button>' +
				'<button type="button" class="fw-le-preview-note__edit">' + ( ( cfg.l10n && cfg.l10n.backToOptions ) || 'Back to the options' ) + '</button></div>' )
				.appendTo( '#fw-le-canvas' );
			$note.find( '.fw-le-preview-note__txt' ).text( ( ( cfg.l10n && cfg.l10n.showingState ) || 'Showing the state:' ) + ' ' + name );
			$note.on( 'click', '.fw-le-preview-note__replay', run ).on( 'click', '.fw-le-preview-note__edit', done );
			window.addEventListener( 'keydown', onKey, true );
			run();
		},

		/** Turn the picked element into a selector, fill the step in, and give the element a class if it needs one. */
		applyPickedTarget: function ( $input, pickedId, pickedEl, fdoc ) {
			var node = this.nodeOf( pickedId );
			if ( ! node ) { return; }
			node.atts = node.atts || {};
			var sel, owner = this.modalItemId;
			var ownerEl = owner ? fdoc.querySelector( '[data-fw-item-id="' + owner + '"]' ) : null;
			var where = pickedId === owner ? 'self' : ( ownerEl && ownerEl.contains( pickedEl ) ? 'inside' : 'page' );
			var cssId = $.trim( String( node.atts.css_id || '' ) ).toLowerCase().replace( /\s+/g, '-' );
			if ( cssId ) {
				sel = '#' + cssId;
			} else {
				var classes = String( node.atts.css_class || '' ).split( /\s+/ ).filter( Boolean );
				var mine = classes.filter( function ( c ) { return /^ix-[a-z0-9]+$/i.test( c ); } )[ 0 ];
				if ( ! mine ) {
					mine = 'ix-' + String( pickedId ).replace( /[^a-z0-9]/gi, '' ).slice( 0, 6 ).toLowerCase();
					if ( where !== 'self' ) {
						this.recordHistory( this.snapshot() );
						classes.push( mine );
						node.atts.css_class = classes.join( ' ' );
						this.markDirty();
						this.syncFrameModel();
						this.renderItem( pickedId );
					}
				}
				sel = '.' + mine;
			}
			// Find this step's "Animate" select: the nearest container above the field that holds one.
			var $box = $input.parent(), $target = $();
			while ( $box.length && ! $box.is( 'body' ) ) {
				$target = $box.find( 'select[name$="[target]"], select[id$="-target"]' );
				if ( $target.length ) { break; }
				$box = $box.parent();
			}
			if ( $target.length === 1 ) { $target.val( where ).trigger( 'change' ); }
			$input.val( where === 'self' ? '' : sel ).trigger( 'input' ).trigger( 'change' );
			notify( where === 'self'
				? ( ( cfg.l10n && cfg.l10n.pickedSelf ) || 'Step set to animate this element.' )
				: ( ( ( cfg.l10n && cfg.l10n.picked ) || 'Target set:' ) + ' ' + sel ), 'success' );
		},

		/** POST the current model (json + nonce + the focused element) into a named iframe. */
		postTo: function ( target, url, focus ) {
			var $f = $( '<form method="post" style="display:none">' +
				'<input type="hidden" name="json"><input type="hidden" name="nonce"><input type="hidden" name="focus"></form>' )
				.attr( { action: url, target: target } ).appendTo( 'body' );
			$f.find( '[name="json"]' ).val( JSON.stringify( this.model ) );
			$f.find( '[name="nonce"]' ).val( cfg.nonce );
			$f.find( '[name="focus"]' ).val( focus || '' );
			$f[ 0 ].submit();
			$f.remove();
		},
		/** In the freshly loaded Preview canvas, start the played element just below the screen, then glide it
		 *  to the middle — so a scroll-into-view entrance plays as it would for a visitor. */
		focusPlayed: function () {
			if ( ! this.playId ) { return; }
			var win, doc;
			try { win = this.$.frame[ 0 ].contentWindow; doc = win.document; } catch ( e ) { return; }
			var el = doc && doc.querySelector( '[data-fw-le-focus]' );
			if ( ! el ) { return; }
			var top = el.getBoundingClientRect().top + win.pageYOffset;
			var vh = win.innerHeight || 800, h = el.offsetHeight || 0;
			win.scrollTo( 0, Math.max( 0, top - vh - 20 ) );
			win.setTimeout( function () {
				var target = Math.max( 0, top - Math.max( 40, ( vh - Math.min( h, vh ) ) / 2 ) );
				try { win.scrollTo( { top: target, behavior: 'smooth' } ); } catch ( e ) { win.scrollTo( 0, target ); }
			}, 450 );
		},
		showPreviewNote: function ( on ) {
			var $n = $( '#fw-le-preview-note' );
			if ( ! on ) { $n.remove(); return; }
			var txt = this.playId
				? ( ( cfg.l10n && cfg.l10n.playNote ) || 'Playing the selected element, with your unsaved changes.' )
				: ( ( cfg.l10n && cfg.l10n.previewNote ) || 'Preview: the page as visitors see it, with your unsaved changes.' );
			if ( $n.length ) { $n.find( '.fw-le-preview-note__txt' ).text( txt ); return; }
			var self = this;
			$( '<div id="fw-le-preview-note" class="fw-le-preview-note" role="status">' +
				'<span class="dashicons dashicons-controls-play"></span>' +
				'<span class="fw-le-preview-note__txt"></span>' +
				'<button type="button" class="fw-le-preview-note__replay">' + ( ( cfg.l10n && cfg.l10n.replay ) || 'Replay' ) + '</button>' +
				'<button type="button" class="fw-le-preview-note__edit">' + ( ( cfg.l10n && cfg.l10n.backToEdit ) || 'Back to Edit' ) + '</button>' +
			'</div>' ).appendTo( '#fw-le-canvas' )
				.on( 'click', '.fw-le-preview-note__replay', function () { self.postPreview(); } )
				.on( 'click', '.fw-le-preview-note__edit', function () { self.setMode( 'edit' ); } )
				.find( '.fw-le-preview-note__txt' ).text( txt );
		},

		/** Switch to the classic backend builder for this page (warns if unsaved). */
		onBackend: function () {
			var url = cfg.editUrl;
			if ( ! url ) { return; }
			var go = function () { window.location.href = url; };
			if ( this.dirty ) {
				this.confirm( {
					title:       'Discard unsaved changes?',
					message:     'You have unsaved edits here. Switching to the backend builder will discard them.',
					confirmText: 'Switch',
					danger:      true
				}, go );
				return;
			}
			go();
		},

		onExit: function () {
			var self = this;
			var leave = function () { window.location.href = cfg.exitUrl || '/'; };
			if ( this.dirty ) {
				this.confirm( {
					title:       'Discard unsaved changes?',
					message:     'You have unsaved edits on this page. Leaving will discard them.',
					confirmText: 'Leave',
					danger:      true
				}, leave );
				return;
			}
			leave();
		},

		setStatus: function ( state, text ) {
			this.$.status.attr( 'data-state', state ).text( text );
		},

		/* ---- diagnostics HUD ------------------------------------------- */

		// Open with Ctrl+Alt+D (or auto-open via ?fw-le-debug on the boot URL). Polls
		// the canvas for its diagnostics and renders a copyable report — built for
		// triaging "can't select anything on a live site" (cache/optimizer stripping
		// the edit-render stamps, an id mismatch, or pointer-event interception).
		// The shell is a front-end document (it calls wp_head/wp_footer), so the active
		// theme's scripts load too. Agency themes often hijack the wheel (smooth-scroll
		// / locomotive) at the document/window level, which swallows the native scroll
		// of the shell's own scrollable UI — the options modal AND the side panels (Add
		// / Sections / Templates / History). The wheel ends up moving nothing (or the
		// theme's fake page scroll) instead of the panel under the cursor.
		//
		// Take over wheel scrolling for the WHOLE shell chrome ourselves, in the CAPTURE
		// phase (passive:false so preventDefault sticks): walk up from the cursor to the
		// nearest scrollable ancestor that can move in the wheel's direction, scroll it,
		// and stop the event reaching the theme's global handler. A scroller sitting at
		// its edge is skipped so an outer one can take over; if nothing can scroll we
		// leave the event alone. (Wheel over the canvas iframe is a separate document, so
		// it never reaches this handler — the frame scrolls itself.)
		setupWheelScroll: function () {
			window.addEventListener( 'wheel', function ( e ) {
				var node = e.target;
				while ( node && node.nodeType === 1 && node !== document.body ) {
					if ( node.scrollHeight - node.clientHeight > 1 ) {
						var oy = window.getComputedStyle( node ).overflowY;
						if ( oy === 'auto' || oy === 'scroll' ) {
							var atTop    = node.scrollTop <= 0;
							var atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
							if ( ( e.deltaY < 0 && ! atTop ) || ( e.deltaY > 0 && ! atBottom ) ) {
								var d = e.deltaY;
								if ( e.deltaMode === 1 ) { d *= 16; }                 // lines → px
								else if ( e.deltaMode === 2 ) { d *= node.clientHeight; } // pages
								node.scrollTop += d;
								e.preventDefault();
								e.stopImmediatePropagation();
								return;
							}
							// Scrollable but pinned at its edge in this direction — let an
							// outer scroller (if any) take it: keep walking up.
						}
					}
					node = node.parentNode;
				}
				// Nothing scrollable under the cursor — leave the event alone.
			}, { capture: true, passive: false } );
		},

		setupDebug: function () {
			var self = this;
			$( document ).on( 'keydown', function ( e ) {
				if ( ( e.ctrlKey || e.metaKey ) && e.altKey && ( e.key === 'd' || e.key === 'D' ) ) {
					e.preventDefault();
					self.toggleDebug();
				}
			} );
			if ( cfg.debug || /[?&]fw-le-debug\b/.test( window.location.search ) ) {
				this.toggleDebug( true );
			}
		},

		toggleDebug: function ( forceOpen ) {
			if ( ! this.$.debug ) { this.buildDebugHud(); }
			var open = forceOpen === true ? true : ( this.$.debug.css( 'display' ) === 'none' );
			this.$.debug.css( 'display', open ? 'flex' : 'none' );
			if ( open ) {
				this.refreshDebug();
				if ( ! this.debugTimer ) { this.debugTimer = window.setInterval( this.refreshDebug.bind( this ), 1000 ); }
			} else if ( this.debugTimer ) {
				window.clearInterval( this.debugTimer );
				this.debugTimer = null;
			}
		},

		buildDebugHud: function () {
			var self = this;
			this.$.debug = $(
				'<div class="fw-le-debug" style="position:fixed;z-index:2147483647;right:12px;bottom:12px;width:460px;max-height:72vh;' +
					'display:flex;flex-direction:column;background:#111a30;color:#f4f8ff;border:1px solid #3a4f86;border-radius:8px;' +
					'box-shadow:0 12px 40px rgba(0,0,0,.55);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">' +
					'<div style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #3a4f86;">' +
						'<strong style="flex:1;color:#fff;">Live Editor diagnostics</strong>' +
						'<button type="button" class="fw-le-debug__test" style="cursor:pointer;background:#1f5a3a;color:#fff;border:1px solid #2f8a5a;border-radius:5px;padding:3px 8px;">Test render</button>' +
						'<button type="button" class="fw-le-debug__opcache" style="cursor:pointer;background:#6a3a1f;color:#fff;border:1px solid #a8662f;border-radius:5px;padding:3px 8px;">Flush OpCache</button>' +
						'<button type="button" class="fw-le-debug__copy" style="cursor:pointer;background:#2a3f73;color:#fff;border:1px solid #4a66a8;border-radius:5px;padding:3px 8px;">Copy</button>' +
						'<button type="button" class="fw-le-debug__close" style="cursor:pointer;background:transparent;color:#c8d6f5;border:0;font-size:16px;line-height:1;">×</button>' +
					'</div>' +
					'<pre class="fw-le-debug__body" style="margin:0;padding:10px;overflow:auto;white-space:pre-wrap;word-break:break-word;color:#f4f8ff;text-shadow:none;"></pre>' +
				'</div>'
			).appendTo( 'body' );

			this.$.debug.find( '.fw-le-debug__close' ).on( 'click', function () { self.toggleDebug( false ); } );
			this.$.debug.find( '.fw-le-debug__test' ).on( 'click', function () { self.testFreshRender( this ); } );
			this.$.debug.find( '.fw-le-debug__opcache' ).on( 'click', function () { self.flushOpcache( this ); } );
			this.$.debug.find( '.fw-le-debug__copy' ).on( 'click', function () {
				var txt = self.formatDiag( self.lastDiag || {} );
				var done = function () { $( this ).text( 'Copied' ); }.bind( this );
				if ( navigator.clipboard && navigator.clipboard.writeText ) {
					navigator.clipboard.writeText( txt ).then( done, function () {} );
				} else {
					var ta = document.createElement( 'textarea' );
					ta.value = txt; document.body.appendChild( ta ); ta.select();
					try { document.execCommand( 'copy' ); } catch ( e ) {}
					document.body.removeChild( ta ); done();
				}
				var btn = this;
				window.setTimeout( function () { btn.textContent = 'Copy'; }, 1200 );
			} );
		},

		refreshDebug: function () {
			// Ask the canvas for its snapshot; renderDebug runs again when it replies.
			this.toFrame( 'diag-request', {} );
			this.renderDebug();
		},

		// Force-flush PHP OpCache (stale bytecode is why updated views run an old way),
		// then automatically re-run Test render so both results land in the panel.
		flushOpcache: function ( btn ) {
			var self = this;
			if ( btn ) { btn.textContent = 'Flushing…'; }
			this.ajax( cfg.actions.opcacheFlush, {}, function ( r ) {
				var d = r && r.data ? r.data : r;
				self.opcacheResult = 'OpCache flush → ' + JSON.stringify( d );
				window.console && console.log( '[fw-le-shell] ' + self.opcacheResult );
				if ( btn ) { btn.textContent = 'Flush OpCache'; }
				self.renderDebug();
				// A flush clears the shared cache; the NEXT request recompiles. Give it a
				// beat, then test-render (a fresh request) — it should now stamp.
				window.setTimeout( function () { self.testFreshRender( null ); }, 400 );
			} );
		},

		// Non-destructive test of the escape-hatch: render the model fresh via the
		// render_page AJAX (admin-ajax, force_edit_render — bypasses theme/the_content
		// rendering) and report how many stamps the produced HTML contains, WITHOUT
		// swapping it into the canvas. If this returns stamps>0 while the live page has
		// 0, the self-healing auto-render fix will work on this site.
		testFreshRender: function ( btn ) {
			var self = this;
			if ( btn ) { btn.textContent = 'Testing…'; }
			this.ajax( cfg.actions.renderPage, { json: JSON.stringify( this.model ) }, function ( r ) {
				var summary, html = '';
				if ( r && r.success && r.data && typeof r.data.html === 'string' ) {
					html = r.data.html;
					var tmp = document.createElement( 'div' );
					tmp.innerHTML = html;
					var stamps = tmp.querySelectorAll( '[data-fw-item-id]' ).length;
					summary = 'Fresh AJAX render → ' + stamps + ' stamps in ' + html.length + ' chars.';
				} else {
					summary = 'render_page AJAX FAILED. response: ' + JSON.stringify( r && r.data ? r.data : r ).slice( 0, 400 );
				}
				// Stash the full produced HTML so it shows in the HUD and copies with Copy.
				self.testRender = { summary: summary, html: html };
				window.console && console.log( '[fw-le-shell] ' + summary + '\nHTML:\n' + html );
				self.renderDebug();
				window.alert( summary + '\n\nThe full produced HTML is now at the top of the diagnostics panel — click Copy and paste it to me.' );
				if ( btn ) { btn.textContent = 'Test render'; }
			} );
		},

		renderDebug: function () {
			if ( ! this.$.debug || this.$.debug.css( 'display' ) === 'none' ) { return; }
			var fwScripts = Array.prototype.map.call( document.scripts, function ( s ) { return s.src; } )
				.filter( function ( s ) { return /\/(fw|backend-options|fw-events)\b|fw\.js/.test( s ); } );
			this.lastDiag = {
				shell: {
					version:       cfg.version || '?',
					frameReady:    !! this.frameReady,
					modelItems:    this.model.length,
					indexed:       Object.keys( this.index ).length,
					optionsModal:  typeof fw !== 'undefined' && !! ( fw && fw.OptionsModal ),
					runtime:       cfg.runtime || null,
					fwScriptCount: fwScripts.length,
					errors:        SHELL_ERRORS.slice()
				},
				frame: this.frameDiag || '(awaiting canvas response…)'
			};
			var pre = this.$.debug.find( '.fw-le-debug__body' )[ 0 ];
			if ( pre ) { pre.textContent = this.formatDiag( this.lastDiag ); }
		},

		// Lead with a plain-language verdict, then the raw JSON for copy/paste.
		formatDiag: function ( d ) {
			var f = d.frame, out = [];
			out.push( '=== UnysonPlus Live Editor diagnostics ===' );
			if ( this.opcacheResult ) {
				out.push( this.opcacheResult );
				out.push( '' );
			}
			if ( this.testRender ) {
				out.push( '--- TEST RENDER (fresh model via render_page AJAX) ---' );
				out.push( this.testRender.summary );
				out.push( 'PRODUCED HTML:' );
				out.push( this.testRender.html || '(empty)' );
				out.push( '--- end test render ---' );
				out.push( '' );
			}
			if ( d.shell ) {
				out.push( 'shell: v' + d.shell.version + '  frameReady=' + d.shell.frameReady +
					'  modelItems=' + d.shell.modelItems + '  indexed=' + d.shell.indexed +
					'  optionsModal=' + d.shell.optionsModal );
				if ( d.shell.errors && d.shell.errors.length ) { out.push( 'shell errors: ' + d.shell.errors.join( ' | ' ) ); }
			}
			if ( f && typeof f === 'object' ) {
				out.push( 'canvas: v' + f.version + '  started=' + f.started + '  eventsBound=' + f.eventsBound +
					'  overlay=' + f.overlayPresent );
				out.push( 'canvas: indexed=' + f.indexed + '  DOM stamps=' + f.domStamps +
					'  matched=' + f.matched + '  mousemove=' + f.moveCount + ( f.lastMove ? ' (' + f.lastMove + ')' : '' ) );
				if ( f.errors && f.errors.length ) { out.push( 'canvas errors: ' + f.errors.join( ' | ' ) ); }
				var sd = f.serverDiag;
				if ( sd ) {
					out.push( 'server: editRender=' + sd.editRender + '  stamped=' + sd.stamped +
						'  forcedWrappers=' + sd.forcedWrappers + '  the_content runs=' + sd.theContentRuns +
						' (len=' + sd.theContentLen + ')  theme=' + sd.theme + '  tpl=' + ( sd.template || '-' ) );
					out.push( 'server: builderActive=' + sd.builderActive + '  hasBuilderJson=' + sd.hasBuilderJson +
						'  scSurvived=' + sd.scSurvived );
					out.push( 'server: shortcodesVer=' + sd.shortcodesVer + '  pageBuilderVer=' + sd.pageBuilderVer +
						'  helpers=' + sd.helperWrapper + '/' + sd.helperNeeds +
						'  registered section=' + sd.scSection + ' text_block=' + sd.scTextBlock );
					out.push( 'server: stampHooked=' + sd.stampHooked + '  probeFired=' + sd.probeFired +
						'  wrapperCalls=' + sd.wrapperCalls + '  wrapperEditCalls=' + sd.wrapperEditCalls +
						'  (sc_build_wrapper_attr invocations during the real render)' );
					out.push( 'server: opcacheEnabled=' + sd.opcacheEnabled + '  validate_timestamps=' + sd.opcacheValidate +
						'  revalidate_freq=' + sd.opcacheFreq + '  canReset=' + sd.opcacheCanReset );
					out.push( 'server: shortcodesPath=' + sd.shortcodesPath );
					out.push( 'server: sectionView=' + sd.sectionView );
					out.push( 'server: sectionViewIsCurrent(file has sc_build_wrapper_attr)=' + sd.sectionViewIsCurrent );
					if ( sd.theContentSample ) {
						out.push( 'content head (raw):  ' + JSON.stringify( sd.theContentSample.slice( 0, 120 ) ) );
					}
					if ( sd.theContentLate ) {
						out.push( 'content head (after do_shortcode): ' + JSON.stringify( sd.theContentLate.slice( 0, 120 ) ) );
					}
				} else {
					out.push( 'server: (no _fwLeServerDiag — wp_footer probe absent: footer not rendered, or an' );
					out.push( '         optimizer stripped the inline script)' );
				}
				out.push( '' );
				if ( f.domStamps === 0 && sd && sd.stamped > 0 ) {
					out.push( 'VERDICT: the server DID stamp ' + sd.stamped + ' elements, but the browser DOM has 0 →' );
					out.push( 'an HTML optimizer / minifier is STRIPPING data-* attributes after render.' );
					out.push( 'Fix: disable attribute minification, or exclude ?fw-live-editor-frame=1 from it.' );
				} else if ( f.domStamps === 0 && sd && sd.stamped === 0 && sd.builderActive === false ) {
					out.push( 'VERDICT: builder_active is FALSE for this page → the page-builder serves the' );
					out.push( 'pre-rendered post_content (static HTML) instead of live shortcodes, so nothing is' );
					out.push( 'stamped. The page was likely saved/imported with the builder toggled off (JSON is' );
					out.push( ( sd.hasBuilderJson ? 'present' : 'MISSING' ) + '). Fix: re-enable the page builder on this page (open it in the' );
					out.push( 'backend builder and Update), or the editor can force live rendering regardless.' );
				} else if ( f.domStamps === 0 && sd && sd.stamped === 0 && sd.scSurvived ) {
					out.push( 'VERDICT: the canvas received live "[section …]" shortcodes but they were NOT consumed by' );
					out.push( 'do_shortcode (still present after rendering). registered: section=' + sd.scSection +
						' text_block=' + sd.scTextBlock + '.' );
					out.push( 'The shortcodes aren\'t registered on this request — the shortcodes extension didn\'t' );
					out.push( 'load/run. Fix: ensure the Shortcodes + Page Builder extensions are active & current.' );
				} else if ( f.domStamps === 0 && sd && sd.stamped === 0 && ! sd.helperWrapper ) {
					out.push( 'VERDICT: the stamping helper sc_build_wrapper_attr() does NOT exist on this site →' );
					out.push( 'the Shortcodes extension is OLDER than the Live Editor requires. Fix: update the' );
					out.push( 'Shortcodes + Page Builder extensions (shortcodesVer=' + sd.shortcodesVer +
						', pageBuilderVer=' + sd.pageBuilderVer + ').' );
				} else if ( f.domStamps === 0 && sd && sd.stampHooked && sd.probeFired === false ) {
					out.push( 'VERDICT: CONFIRMED — the deployed shortcode-build-helper.php is STALE. Our stamp filter' );
					out.push( 'IS registered (stampHooked=true) but calling sc_build_wrapper_attr does NOT run it' );
					out.push( '(probeFired=false) → the deployed function is missing its' );
					out.push( 'apply_filters(\'sc_build_wrapper_attr\') line, even though its version reads ' + sd.shortcodesVer + '.' );
					out.push( 'Fix: re-upload the Shortcodes extension files (the build on this site is older than' );
					out.push( 'its version number claims), then clear the WP Engine object cache.' );
				} else if ( f.domStamps === 0 && sd && sd.stampHooked === false ) {
					out.push( 'VERDICT: our stamp filter is NOT registered (stampHooked=false) → the Live Editor' );
					out.push( 'extension did not hook sc_build_wrapper_attr this request. Unexpected — report this.' );
				} else if ( f.domStamps === 0 && sd && sd.probeFired && sd.wrapperCalls === 0 && sd.theContentRuns > 0 ) {
					out.push( 'VERDICT: CONFIRMED — STALE PHP OpCache. The stamping code works (probeFired=true) but' );
					out.push( 'sc_build_wrapper_attr is never called during render (wrapperCalls=0) because the' );
					out.push( 'shortcode VIEWS are running OLD bytecode that predates the stamping integration —' );
					out.push( 'the disk files are current but OpCache (validate_timestamps=' + sd.opcacheValidate + ') is' );
					out.push( 'serving stale compiled code. WP Engine "Clear all caches" does NOT flush OpCache.' );
					out.push( 'FIX: click the "Flush OpCache" button above, then "Test render" (stamps should appear),' );
					out.push( 'then hard-refresh the editor. canReset=' + sd.opcacheCanReset + '.' );
				} else if ( f.domStamps === 0 && sd && sd.wrapperCalls > 0 && sd.wrapperEditCalls === 0 ) {
					out.push( 'VERDICT: sc_build_wrapper_attr ran ' + sd.wrapperCalls + ' times but is_edit_render was FALSE' );
					out.push( 'every time (wrapperEditCalls=0) → the canvas request wasn\'t flagged as edit-render' );
					out.push( 'during content rendering (a memoization/timing issue). Report this.' );
				} else if ( f.domStamps === 0 && sd && sd.wrapperEditCalls > 0 && sd.stamped === 0 ) {
					out.push( 'VERDICT: sc_build_wrapper_attr ran in edit mode ' + sd.wrapperEditCalls + ' times but stamped 0 →' );
					out.push( 'the atts passed to it have no unique_id. The shortcode→atts path is dropping unique_id.' );
				} else if ( f.domStamps === 0 && sd && sd.stamped === 0 && sd.theContentRuns > 0 ) {
					out.push( 'VERDICT: live shortcodes reached the canvas but NONE stamped (stamped=0, wrapperCalls=' +
						sd.wrapperCalls + '). Shortcodes/Page Builder build out of sync, or output cached.' );
					out.push( 'Fix: re-upload the extensions and purge the object cache.' );
				} else if ( f.domStamps === 0 && sd && sd.theContentRuns === 0 ) {
					out.push( 'VERDICT: the_content never ran in the canvas (theme front-page/template renders the' );
					out.push( 'builder a different way), so nothing was stamped. Theme=' + sd.theme + ', tpl=' + ( sd.template || '-' ) + '.' );
				} else if ( f.domStamps === 0 && sd && ! sd.editRender ) {
					out.push( 'VERDICT: editRender=false server-side → the frame request was NOT recognized as the' );
					out.push( 'editor canvas (is_frame_request returned false). Likely the ?fw-live-editor-frame query' );
					out.push( 'was dropped, or edit-permission/builder-post check failed for this request.' );
				} else if ( f.domStamps === 0 ) {
					out.push( 'VERDICT: No data-fw-item-id stamps in the canvas markup, and no server probe to say why' );
					out.push( '(see server line above). Most likely a page cache / HTML optimizer. Fix: exclude the' );
					out.push( 'editor frame (?fw-live-editor-frame=1) from caching/optimization, or purge the cache.' );
				} else if ( f.matched === 0 ) {
					out.push( 'VERDICT: ' + f.domStamps + ' stamps present but NONE match the model ids → id mismatch' );
					out.push( '(the rendered HTML is from a different/older save than the loaded model).' );
				} else if ( f.moveCount === 0 ) {
					out.push( 'VERDICT: stamps present & matched, but no pointer events reached the canvas →' );
					out.push( 'something is intercepting the mouse (an overlay element or a fixed-position' );
					out.push( 'theme/plugin layer above the canvas). Selection logic is fine.' );
				} else {
					out.push( 'VERDICT: ' + f.matched + ' stamps matched and pointer events are flowing — the core' );
					out.push( 'selection path is healthy. If a specific element still won\'t select, check its' );
					out.push( 'overlay z-index / CSS.' );
				}
			} else {
				out.push( 'canvas: ' + String( f ) );
				out.push( '' );
				out.push( 'VERDICT: the canvas iframe has not answered the diagnostics request. If this' );
				out.push( 'persists, the frame script did not load or a cross-origin issue is blocking' );
				out.push( 'postMessage.' );
			}
			if ( f && typeof f === 'object' && f.sectionTrees && f.sectionTrees.length ) {
				out.push( '' );
				out.push( '--- SECTION DOM (first ' + f.sectionTrees.length + ') ---' );
				for ( var si = 0; si < f.sectionTrees.length; si++ ) {
					out.push( '[section ' + ( si + 1 ) + ']' );
					out.push( f.sectionTrees[ si ] );
				}
				out.push( '--- end section DOM ---' );
			}
			out.push( '' );
			out.push( JSON.stringify( d, null, 2 ) );
			return out.join( '\n' );
		},

		/** Switch the canvas to a device-preview width. The iframe's own viewport
		 *  width drives the page's media queries, so narrowing it shows the real
		 *  responsive layout. `desktop` fills the canvas; tablet/mobile center a
		 *  fixed-width frame. After resizing, the canvas selection overlay is stale,
		 *  so ask the frame to reposition it. */
		setDevice: function ( device, fromTab ) {
			var $btns = $( '#fw-le-devices .fw-le-device' );
			var $btn  = $btns.filter( '[data-device="' + device + '"]' );
			if ( ! $btn.length ) { device = 'desktop'; $btn = $btns.filter( '[data-device="desktop"]' ); }
			var width = parseInt( $btn.attr( 'data-width' ), 10 ) || 0; // 0 = Fit (fills the canvas)
			this.device = device;
			$( 'body' )
				.removeClass( function ( i, c ) { return ( c.match( /\bfw-le-device-\S+/g ) || [] ).join( ' ' ); } )
				.addClass( 'fw-le-device-' + device + ( width ? ' fw-le-device-fixed' : '' ) );
			$btns.each( function () {
				this.classList.toggle( 'is-active', this.getAttribute( 'data-device' ) === device );
				if ( this.classList.contains( 'fw-le-device--menu' ) ) { this.setAttribute( 'aria-checked', this.getAttribute( 'data-device' ) === device ? 'true' : 'false' ); }
			} );
			// The menu toggle lights up when the size shown is one only the menu has (Large, Wide, Full HD …).
			$( '.fw-le-devices__toggle' ).toggleClass( 'is-active', ! $btns.filter( ':not(.fw-le-device--menu)' ).filter( '[data-device="' + device + '"]' ).length );
			var frame = this.$.frame && this.$.frame[ 0 ];
			if ( frame ) { frame.style.width = width ? width + 'px' : ''; }
			// A frame wider than the canvas (Large / Wide / Full HD on a small screen) is zoomed to fit; Fit is 100%.
			var self = this;
			if ( width ) { window.setTimeout( function () { self.fitZoom(); }, 30 ); } else { this.setZoom( 1 ); }
			// Tell the canvas which device is previewed so the Hide/Show eye + the
			// dimming of hidden items track the current breakpoint.
			this.toFrame( 'set-device', { device: device } );
			// The options panel's device tabs follow the previewed size (a tab click passes its own tab).
			window.setTimeout( function () { self.syncDeviceTabs( fromTab ); }, width ? 60 : 300 );
			// The iframe transition settles after ~250ms; nudge the overlay then.
			window.setTimeout( function () { self.toFrame( 'reflow', {} ); }, 280 );
		},

		deviceMenu: function ( open ) {
			$( '.fw-le-devices__menu' ).prop( 'hidden', ! open );
			$( '.fw-le-devices__toggle' ).attr( 'aria-expanded', open ? 'true' : 'false' );
		},

		/** The tier a device shows: a fixed frame's own, or for Fit the one its real width falls in. */
		deviceTab: function () {
			if ( DEVICE_TAB[ this.device ] ) { return DEVICE_TAB[ this.device ]; }
			var frame = this.$.frame && this.$.frame[ 0 ], w = frame ? frame.offsetWidth : window.innerWidth, tier = 'base';
			var bps = ( cfg && cfg.breakpoints ) || [];
			bps.forEach( function ( b ) { if ( w >= b.min ) { tier = b.key; } } );
			return TIER_TO_TAB[ tier ] || 'lg';
		},
		syncDeviceTabs: function ( fromTab ) {
			var tab = ( typeof fromTab === 'string' && fromTab ) ? fromTab : this.deviceTab();
			window.fwPbDevice = tab;
			if ( window.fwEvents && typeof window.fwEvents.trigger === 'function' ) { window.fwEvents.trigger( 'fw:builder:device-preview', tab ); }
		}
	};

	$( function () {
		fwLiveEditor.init();
	} );

	fwLiveEditor.labelFor = labelFor; // the element names shown in the editor, for the add-on scripts (Animate)
	// Narrow screens show some toolbar buttons as icons only (CSS): their label becomes the tooltip.
	$( document ).on( 'mouseenter focus', '#fw-le-add, #fw-le-nav-btn, #fw-le-tpl-btn, #fw-le-hist-btn', function () { if ( ! this.title ) { this.title = $.trim( $( this ).text() ); } } );
	window.fwLiveEditor = fwLiveEditor;

} )( jQuery );
