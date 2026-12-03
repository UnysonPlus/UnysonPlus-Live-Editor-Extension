/**
 * Live Editor — the Classes panel (roadmap 8f).
 *
 * For the selected element:
 *  - its classes (named styles from Theme Settings → Components → Classes) as chips: add one, remove one, or make a
 *    new one. Changing an element's classes is one undo step, saved with the page.
 *  - the presets it wears (box, button, icon badge, image, section style), in the same list, because a preset is a
 *    class with a name; each opens Theme Settings.
 *  - a class editor: change a class's colours, box and text, and every element that has it changes on the canvas at
 *    once. Save writes the class to Theme Settings (it is site-wide, so it is not part of the page's undo).
 *  - where else the class is used (elements and pages), and "where it comes from": which class, preset or setting
 *    sets each property of the element.
 *
 * Server side: includes/class-fw-le-classes.php (AJAX action fw_le_classes). Extends window.fwLiveEditor.
 */
( function ( $ ) {
	'use strict';

	var app = window.fwLiveEditor;
	var cfg = window._fwLiveEditor || {};
	if ( ! app || ! $ ) { return; }

	function notify( msg, type ) {
		if ( window.fw && window.fw.notify ) { window.fw.notify( msg, type || 'info' ); } else { window.alert( msg ); }
	}
	function esc( s ) {
		return String( s == null ? '' : s ).replace( /[&<>"']/g, function ( c ) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ]; } );
	}
	function slugify( s ) { return String( s || '' ).toLowerCase().replace( /[^a-z0-9]+/g, '-' ).replace( /^-+|-+$/g, '' ); }
	function call( op, data ) {
		return $.post( cfg.ajaxUrl, $.extend( { action: 'fw_le_classes', op: op, post_id: cfg.postId, nonce: cfg.nonce }, data || {} ) ).then( function ( r ) {
			if ( r && r.success ) { return r.data; }
			return $.Deferred().reject( ( r && r.data && r.data.message ) || 'Something went wrong.' ).promise();
		}, function ( x ) {
			return $.Deferred().reject( ( x && x.responseJSON && x.responseJSON.data && x.responseJSON.data.message ) || 'The site did not answer.' ).promise();
		} );
	}

	var S = { data: null, open: false, editing: null, draft: null, origins: null, loading: false };

	/* ---- toolbar + panel ------------------------------------------------- */
	var $btn = $( '<button type="button" id="fw-le-classes" class="fw-le-btn fw-le-btn--icon fw-le-btn--ghost" title="Classes: named styles shared by elements"><span class="dashicons dashicons-tag"></span></button>' ).insertBefore( '#fw-le-status' );
	var $p = $( '<aside class="fw-le-cpanel fw-le-clpanel" role="complementary" aria-label="Classes" hidden>' +
		'<div class="fw-le-cpanel__head"><strong>Classes</strong><button type="button" class="fw-le-cpanel__x" aria-label="Close">×</button></div>' +
		'<div class="fw-le-cpanel__list fw-le-cl__body"></div></aside>' ).appendTo( 'body' );
	var $b = $p.find( '.fw-le-cl__body' );
	$btn.on( 'click', function () { panel( ! S.open ); } );
	$p.on( 'click', '.fw-le-cpanel__x', function () { panel( false ); } );

	function panel( open ) {
		S.open = !! open;
		$p.prop( 'hidden', ! S.open );
		$btn.toggleClass( 'is-active', S.open );
		if ( S.open ) { load( true ).then( render ); render(); }
		else { closeEditor( false ); }
	}

	function load( fresh ) {
		S.loading = true;
		return call( 'list', { fresh: fresh ? 1 : 0 } ).then( function ( d ) {
			S.data = d; S.loading = false;
			app.toFrame( 'class-css', { css: d.css } );
			return d;
		}, function ( m ) { S.loading = false; notify( m, 'error' ); } );
	}

	/* ---- the selected element ------------------------------------------- */
	function node() { return app.selectedId ? app.nodeOf( app.selectedId ) : null; }
	function elClasses( n ) {
		var v = n && n.atts ? n.atts.style_classes : null;
		if ( typeof v === 'string' ) { v = v.split( /[\s,]+/ ); }
		return Array.isArray( v ) ? v.filter( Boolean ) : [];
	}
	function setElClasses( list ) {
		var n = node();
		if ( ! n ) { return; }
		app.recordHistory();
		if ( ! n.atts || Array.isArray( n.atts ) ) { n.atts = {}; }
		n.atts.style_classes = list;
		app.markDirty();
		app.renderItem( app.selectedId );
		window.setTimeout( askOrigins, 900 );
		render();
	}
	function byslug( slug ) {
		var list = ( S.data && S.data.classes ) || [];
		for ( var i = 0; i < list.length; i++ ) { if ( list[ i ].slug === slug ) { return list[ i ]; } }
		return null;
	}
	function title( c ) {
		var base = c && c.extends ? byslug( c.extends ) : null;
		return base ? base.name + ' › ' + c.name : ( c ? c.name : '' );
	}
	function usageText( slug ) {
		var u = S.data && S.data.usage && S.data.usage[ slug ];
		if ( ! u || ! u.elements ) { return 'Not used on a saved page yet'; }
		return 'Used on ' + u.elements + ' element' + ( u.elements === 1 ? '' : 's' ) + ' on ' + u.pages.length + ' page' + ( u.pages.length === 1 ? '' : 's' );
	}

	function askOrigins() {
		if ( S.open && app.selectedId ) { app.toFrame( 'class-origins', { id: app.selectedId } ); }
	}

	/* ---- render ------------------------------------------------------------ */
	function render() {
		if ( ! S.open ) { return; }
		if ( S.editing ) { renderEditor(); return; }
		var n = node(), h = '';
		if ( ! S.data ) { $b.html( '<p class="fw-le-cpanel__empty">Loading…</p>' ); return; }
		if ( ! n ) {
			h += '<p class="fw-le-cpanel__empty">Select an element to see and change its classes.</p>';
		} else {
			var mine = elClasses( n );
			h += '<div class="fw-le-cl__sec"><div class="fw-le-cl__label">On this element</div><div class="fw-le-cl__chips">';
			mine.forEach( function ( slug ) {
				var c = byslug( slug );
				h += '<span class="fw-le-cl__chip' + ( c ? '' : ' is-missing' ) + '" data-slug="' + esc( slug ) + '">' +
					'<button type="button" class="fw-le-cl__edit" title="' + esc( c ? 'Edit this class: every element that has it changes' : 'This class no longer exists' ) + '">' + esc( c ? title( c ) : slug ) + '</button>' +
					'<button type="button" class="fw-le-cl__rm" aria-label="Remove from this element" title="Remove from this element">×</button></span>';
			} );
			( S.presets || [] ).forEach( function ( pr ) {
				h += '<span class="fw-le-cl__chip is-preset" title="' + esc( pr.label + ': change it in Theme Settings → Components' ) + '"><a href="' + esc( S.data.settingsUrl ) + '" target="_blank" rel="noopener">' + esc( pr.label + ' · ' + pr.name ) + '</a></span>';
			} );
			if ( ! mine.length && ! ( S.presets || [] ).length ) { h += '<span class="fw-le-cl__none">No classes yet.</span>'; }
			h += '</div>';
			var avail = ( S.data.classes || [] ).filter( function ( c ) { return mine.indexOf( c.slug ) < 0; } );
			h += '<div class="fw-le-cl__add"><select class="fw-le-cl__pick"><option value="">Add a class…</option>' +
				avail.map( function ( c ) { return '<option value="' + esc( c.slug ) + '">' + esc( title( c ) ) + '</option>'; } ).join( '' ) +
				'</select>';
			if ( S.data.canEdit ) { h += '<button type="button" class="button fw-le-cl__new">New class</button>'; }
			h += '</div></div>';

			// Where it comes from.
			h += '<div class="fw-le-cl__sec"><div class="fw-le-cl__label">Where its look comes from</div>';
			if ( ! S.origins ) { h += '<p class="fw-le-cpanel__empty">Reading the page…</p>'; }
			else if ( ! S.origins.length ) { h += '<p class="fw-le-cpanel__empty">Nothing styles it beyond the browser defaults.</p>'; }
			else {
				h += '<table class="fw-le-cl__origins"><tbody>' + S.origins.map( function ( o ) {
					var f = o.from || {}, src;
					if ( f.kind === 'class' ) { var c = byslug( f.name ); src = '<button type="button" class="fw-le-cl__srcbtn" data-slug="' + esc( f.name ) + '">Class: ' + esc( c ? title( c ) : f.name ) + '</button>'; }
					else if ( f.kind === 'preset' ) { src = esc( f.label + ': ' + f.name ); }
					else { src = esc( f.label || 'Theme' ); }
					return '<tr class="is-' + esc( f.kind || 'theme' ) + '"><th>' + esc( o.prop ) + '</th><td><span class="fw-le-cl__val">' + esc( o.value ) + '</span><span class="fw-le-cl__src">' + src + '</span></td></tr>';
				} ).join( '' ) + '</tbody></table>';
			}
			h += '</div>';
		}
		// All the classes on the site.
		h += '<div class="fw-le-cl__sec"><div class="fw-le-cl__label">All classes</div>';
		if ( ! ( S.data.classes || [] ).length ) {
			h += '<p class="fw-le-cpanel__empty">No classes yet. Select an element and choose New class, or add them in Theme Settings → Components → Classes.</p>';
		} else {
			h += '<ul class="fw-le-cl__all">' + S.data.classes.map( function ( c ) {
				return '<li><button type="button" class="fw-le-cl__edit" data-slug="' + esc( c.slug ) + '"><code>' + esc( c.selector ) + '</code> ' + esc( title( c ) ) + '</button><span class="fw-le-cl__use">' + esc( usageText( c.slug ) ) + '</span></li>';
			} ).join( '' ) + '</ul>';
		}
		h += '</div>';
		$b.html( h );
	}

	$p.on( 'change', '.fw-le-cl__pick', function () {
		var slug = this.value, n = node();
		if ( ! slug || ! n ) { return; }
		var list = elClasses( n );
		if ( list.indexOf( slug ) < 0 ) { list.push( slug ); }
		setElClasses( list );
	} );
	$p.on( 'click', '.fw-le-cl__rm', function () {
		var slug = $( this ).closest( '.fw-le-cl__chip' ).attr( 'data-slug' );
		setElClasses( elClasses( node() ).filter( function ( s ) { return s !== slug; } ) );
	} );
	$p.on( 'click', '.fw-le-cl__edit, .fw-le-cl__srcbtn', function () {
		var slug = $( this ).attr( 'data-slug' ) || $( this ).closest( '.fw-le-cl__chip' ).attr( 'data-slug' );
		var c = byslug( slug );
		if ( c ) { openEditor( c ); }
	} );
	$p.on( 'click', '.fw-le-cl__new', function () {
		var name = window.prompt( 'Name the new class (for example Card, Eyebrow or Soft shadow):' );
		if ( ! name || ! slugify( name ) ) { return; }
		if ( byslug( slugify( name ) ) ) { notify( 'A class with that name exists: pick it from the list instead.', 'warning' ); return; }
		var c = { slug: slugify( name ), name: name.trim(), extends: '', values: {}, custom_css: '', isNew: true };
		openEditor( c );
	} );

	/* ---- the class editor ---------------------------------------------------- */
	function openEditor( c ) {
		S.editing = c;
		S.draft = { name: c.name, extends: c.extends || '', values: $.extend( {}, c.values ), custom_css: c.custom_css || '' };
		render();
		preview();
	}
	function closeEditor( reRender ) {
		if ( S.editing ) { S.editing = null; S.draft = null; if ( S.data ) { app.toFrame( 'class-css', { css: S.data.css } ); } }
		if ( reRender !== false ) { render(); }
	}

	function renderEditor() {
		var c = S.editing, d = S.draft, f = S.data.fields || [], h = '';
		var groups = { colors: 'Colours', box: 'Box', type: 'Text' };
		h += '<div class="fw-le-cl__edhead"><button type="button" class="fw-le-cl__back">‹ Back</button><strong>' + esc( c.isNew ? 'New class' : title( c ) ) + '</strong></div>';
		h += '<p class="fw-le-cl__hint"><code>.c-' + esc( c.slug ) + '</code> · ' + esc( c.isNew ? 'Saving adds it to this element.' : usageText( c.slug ) + '. Changes show on the canvas now; Save applies them on every page.' ) + '</p>';
		var bases = ( S.data.classes || [] ).filter( function ( x ) { return x.slug !== c.slug && ! x.extends; } );
		h += '<label class="fw-le-cl__row"><span>Combo of</span><select data-k="extends"><option value="">— A class of its own —</option>' + bases.map( function ( x ) { return '<option value="' + esc( x.slug ) + '"' + ( d.extends === x.slug ? ' selected' : '' ) + '>' + esc( x.name ) + '</option>'; } ).join( '' ) + '</select></label>';
		Object.keys( groups ).forEach( function ( g ) {
			h += '<fieldset class="fw-le-cl__grp"><legend>' + esc( groups[ g ] ) + '</legend>';
			f.filter( function ( x ) { return x.group === g; } ).forEach( function ( x ) {
				var v = d.values[ x.key ] || '';
				h += '<label class="fw-le-cl__row"><span>' + esc( x.label ) + '</span>';
				if ( x.kind === 'select' ) {
					h += '<select data-k="' + esc( x.key ) + '">' + Object.keys( x.choices || {} ).map( function ( k ) { return '<option value="' + esc( k ) + '"' + ( String( v ) === k ? ' selected' : '' ) + '>' + esc( x.choices[ k ] ) + '</option>'; } ).join( '' ) + '</select>';
				} else if ( x.kind === 'color' ) {
					var isPal = ( S.data.palette || [] ).some( function ( p ) { return p.slug === v; } );
					h += '<span class="fw-le-cl__color"><select data-pal="' + esc( x.key ) + '"><option value="">—</option>' + ( S.data.palette || [] ).map( function ( p ) { return '<option value="' + esc( p.slug ) + '"' + ( v === p.slug ? ' selected' : '' ) + '>' + esc( p.slug ) + '</option>'; } ).join( '' ) + '<option value="__custom"' + ( v && ! isPal ? ' selected' : '' ) + '>Custom…</option></select>' +
						'<input type="text" data-k="' + esc( x.key ) + '" value="' + esc( isPal ? '' : v ) + '" placeholder="#hex / rgba()"' + ( v && ! isPal ? '' : ' hidden' ) + '>' +
						'<i class="fw-le-cl__sw" style="background:' + esc( isPal ? 'var(--x)' : v ) + '"></i></span>';
				} else {
					h += '<input type="text" data-k="' + esc( x.key ) + '" value="' + esc( v ) + '">';
				}
				h += '</label>';
			} );
			h += '</fieldset>';
		} );
		h += '<label class="fw-le-cl__row fw-le-cl__row--css"><span>Custom CSS</span><textarea data-k="custom_css" rows="3" placeholder="selector:hover img { transform: scale(1.04); }">' + esc( d.custom_css ) + '</textarea></label>';
		h += '<div class="fw-le-cl__actions"><button type="button" class="button fw-le-cl__cancel">Cancel</button><button type="button" class="button button-primary fw-le-cl__save"' + ( S.data.canEdit ? '' : ' disabled title="Only someone who can change Theme Settings can save a class."' ) + '>Save class</button></div>';
		$b.html( h );
		// Swatches for palette picks.
		$b.find( '.fw-le-cl__color' ).each( function () {
			var k = $( this ).find( 'select' ).attr( 'data-pal' ), v = S.draft.values[ k ] || '';
			var pal = ( S.data.palette || [] ).filter( function ( p ) { return p.slug === v; } )[ 0 ];
			$( this ).find( '.fw-le-cl__sw' ).css( 'background', pal ? pal.color : v );
		} );
	}

	$p.on( 'input change', '[data-k]', function () {
		var k = this.getAttribute( 'data-k' );
		if ( ! S.draft ) { return; }
		if ( k === 'extends' || k === 'custom_css' ) { S.draft[ k ] = this.value; }
		else { S.draft.values[ k ] = this.value; }
		$( this ).siblings( '.fw-le-cl__sw' ).css( 'background', this.value );
		preview();
	} );
	$p.on( 'change', '[data-pal]', function () {
		var k = this.getAttribute( 'data-pal' ), v = this.value, $in = $( this ).siblings( 'input' );
		if ( v === '__custom' ) { $in.prop( 'hidden', false ).trigger( 'focus' ); S.draft.values[ k ] = $in.val(); }
		else { $in.prop( 'hidden', true ).val( '' ); S.draft.values[ k ] = v; }
		var pal = ( S.data.palette || [] ).filter( function ( p ) { return p.slug === v; } )[ 0 ];
		$( this ).siblings( '.fw-le-cl__sw' ).css( 'background', pal ? pal.color : ( $in.val() || 'transparent' ) );
		preview();
	} );
	$p.on( 'click', '.fw-le-cl__back, .fw-le-cl__cancel', function () { closeEditor(); askOrigins(); } );
	$p.on( 'click', '.fw-le-cl__save', function () {
		var c = S.editing, d = S.draft, $s = $( this ).prop( 'disabled', true ).text( 'Saving…' );
		var row = $.extend( {}, d.values, { extends: d.extends, custom_css: d.custom_css } );
		// A palette pick is stored as a palette value, like the Theme Settings colour fields.
		( S.data.fields || [] ).forEach( function ( x ) {
			if ( x.kind !== 'color' ) { return; }
			var v = row[ x.key ] || '';
			var isPal = ( S.data.palette || [] ).some( function ( p ) { return p.slug === v; } );
			row[ x.key ] = v === '' ? '' : ( isPal ? { predefined: v, custom: '' } : { predefined: '', custom: v } );
		} );
		call( 'save', { name: d.name, old: c.isNew ? '' : c.slug, row: JSON.stringify( row ) } ).then( function ( data ) {
			S.data = data;
			app.toFrame( 'class-css', { css: data.css } );
			var wasNew = c.isNew;
			S.editing = null; S.draft = null;
			if ( wasNew && node() ) {
				var list = elClasses( node() );
				if ( list.indexOf( c.slug ) < 0 ) { list.push( c.slug ); }
				setElClasses( list );
			} else { render(); askOrigins(); }
			notify( 'Class saved: every element that has it now uses it.', 'success' );
		}, function ( m ) { notify( m, 'error' ); $s.prop( 'disabled', false ).text( 'Save class' ); } );
	} );

	/* ---- live preview (the same rules as unysonplus_style_classes_css()) ----- */
	function colorCss( v ) {
		var pal = ( S.data.palette || [] ).filter( function ( p ) { return p.slug === v; } )[ 0 ];
		return pal ? 'var(--color-' + pal.slug + ',' + pal.color + ')' : v;
	}
	function safe( v ) { v = String( v || '' ).trim(); return /[{};<>\\]|\/\*/.test( v ) ? '' : v; }
	function classCss( c, all ) {
		var base = c.extends && all.filter( function ( x ) { return x.slug === c.extends; } )[ 0 ];
		var sel = base ? '.c-' + base.slug + '.c-' + c.slug : '.c-' + c.slug, d = '', hv = '', css = '';
		( S.data.fields || [] ).forEach( function ( x ) {
			var v = safe( c.values[ x.key ] );
			if ( ! v ) { return; }
			if ( x.kind === 'color' ) { v = colorCss( v ); }
			else if ( x.kind === 'length' && /^-?\d+(\.\d+)?$/.test( v ) && v !== '0' ) { v += 'px'; }
			if ( x.hover ) { hv += x.prop + ':' + v + ';'; } else { d += x.prop + ':' + v + ';'; }
		} );
		if ( d ) { css += sel + '{' + d + '}'; }
		if ( hv ) { css += sel + ':hover{' + hv + '}'; }
		var cc = String( c.custom_css || '' ).trim();
		if ( cc && ! /<\/?style|<script/i.test( cc ) ) { css += cc.indexOf( '{' ) < 0 ? sel + '{' + cc.replace( /[;\s]+$/, '' ) + ';}' : cc.replace( /\bselector\b|\{\{SELECTOR\}\}/g, sel ); }
		return css;
	}
	function preview() {
		if ( ! S.editing || ! S.data ) { return; }
		var all = ( S.data.classes || [] ).map( function ( x ) { return x.slug === S.editing.slug ? null : x; } ).filter( Boolean );
		var me = { slug: S.editing.slug, extends: S.draft.extends, values: S.draft.values, custom_css: S.draft.custom_css };
		all.push( me );
		var css = '', plain = all.filter( function ( x ) { return ! x.extends; } ), combos = all.filter( function ( x ) { return x.extends; } );
		plain.concat( combos ).forEach( function ( x ) { css += classCss( x, all ); } );
		app.toFrame( 'class-css', { css: css } );
	}

	/* ---- selection + origins --------------------------------------------- */
	var origSelect = app.onSelect;
	app.onSelect = function () {
		origSelect.apply( this, arguments );
		S.origins = null; S.presets = [];
		if ( S.open && ! S.editing ) { render(); askOrigins(); }
	};

	window.fwLeClasses = {
		onOrigins: function ( payload ) {
			if ( ! payload || payload.id !== app.selectedId ) { return; }
			S.origins = payload.list || [];
			// The presets it wears, from the sources the frame found.
			var seen = {};
			S.presets = S.origins.filter( function ( o ) { return o.from && o.from.kind === 'preset'; } ).map( function ( o ) { return o.from; } ).filter( function ( f ) {
				var k = f.label + f.name; if ( seen[ k ] ) { return false; } seen[ k ] = 1; return true;
			} );
			if ( S.open && ! S.editing ) { render(); }
		},
		open: function () { panel( true ); }
	};
} )( window.jQuery );
