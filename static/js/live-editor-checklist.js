/**
 * Live Editor — the "Get started" checklist (roadmap 8i).
 *
 * A toolbar button with the progress (3/8) opens a short list of what a new site needs. Each item is checked against
 * the site itself (includes/class-fw-le-checklist.php), so it ticks off wherever the work was done; the list refreshes
 * when the panel opens, when the editor saves, and when the window gets focus back (after a Theme Settings tab).
 * It opens by itself the first time while unfinished; "Hide this list" puts it away for this user (the button stays,
 * and the panel can bring it back). The button goes away when everything is done.
 */
( function ( $ ) {
	'use strict';

	var app = window.fwLiveEditor;
	var cfg = window._fwLiveEditor || {};
	if ( ! app || ! $ ) { return; }

	function esc( s ) {
		return String( s == null ? '' : s ).replace( /[&<>"']/g, function ( c ) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ]; } );
	}
	function call( op ) {
		return $.post( cfg.ajaxUrl, { action: 'fw_le_checklist', op: op, post_id: cfg.postId, nonce: cfg.nonce } ).then( function ( r ) {
			return r && r.success ? r.data : $.Deferred().reject().promise();
		} );
	}

	var S = { data: null, open: false, first: true };
	var $btn = $( '<button type="button" id="fw-le-checklist" class="fw-le-btn fw-le-btn--ghost" title="Get started: what this site still needs" hidden>' +
		'<span class="dashicons dashicons-yes-alt"></span><span class="fw-le-gs__count"></span></button>' ).insertBefore( '#fw-le-status' );
	var $p = $( '<aside class="fw-le-cpanel fw-le-gs" role="complementary" aria-label="Get started" hidden>' +
		'<div class="fw-le-cpanel__head"><strong>Get started</strong><button type="button" class="fw-le-cpanel__x" aria-label="Close">×</button></div>' +
		'<div class="fw-le-cpanel__list fw-le-gs__body"></div></aside>' ).appendTo( 'body' );

	$btn.on( 'click', function () { panel( ! S.open ); } );
	$p.on( 'click', '.fw-le-cpanel__x', function () { panel( false ); } );
	$p.on( 'click', '.fw-le-gs__hide', function () {
		call( 'dismiss' ).then( function ( d ) { S.data = d; panel( false ); } );
	} );
	$p.on( 'click', '.fw-le-gs__restore', function () { call( 'restore' ).then( function ( d ) { S.data = d; render(); } ); } );

	function panel( open ) {
		S.open = !! open;
		$p.prop( 'hidden', ! S.open );
		$btn.toggleClass( 'is-active', S.open );
		if ( S.open ) { refresh(); }
	}

	function refresh() {
		return call( 'status' ).then( function ( d ) {
			S.data = d;
			render();
			if ( S.first ) {
				S.first = false;
				// Open by itself once per editor visit while unfinished and not hidden by this user.
				if ( d.done < d.total && ! d.dismissed ) { panel( true ); }
			}
		} );
	}

	function render() {
		var d = S.data;
		if ( ! d ) { return; }
		var all = d.total > 0 && d.done >= d.total;
		$btn.prop( 'hidden', all && ! S.open ).find( '.fw-le-gs__count' ).text( d.done + '/' + d.total );
		var pct = d.total ? Math.round( 100 * d.done / d.total ) : 0;
		var h = '<div class="fw-le-gs__bar" role="progressbar" aria-valuemin="0" aria-valuemax="' + d.total + '" aria-valuenow="' + d.done + '"><i style="width:' + pct + '%"></i></div>';
		h += '<p class="fw-le-gs__sum">' + ( all ? 'All done: your site has everything it needs to go live.' : d.done + ' of ' + d.total + ' done. Each step ticks itself off when the site has it.' ) + '</p><ol class="fw-le-gs__list">';
		d.items.forEach( function ( it ) {
			h += '<li class="' + ( it.done ? 'is-done' : '' ) + '"><span class="fw-le-gs__tick" aria-hidden="true">' + ( it.done ? '✓' : '' ) + '</span><div>' +
				'<strong>' + esc( it.label ) + '</strong><span class="fw-le-gs__hint">' + esc( it.hint ) + '</span>' +
				( ! it.done && it.url ? '<a class="fw-le-gs__go" href="' + esc( it.url ) + '" target="_blank" rel="noopener">' + esc( it.cta || 'Open' ) + ' ↗</a>' : '' ) +
				'<span class="screen-reader-text">' + ( it.done ? 'Done' : 'Not done yet' ) + '</span></div></li>';
		} );
		h += '</ol>';
		h += d.dismissed
			? '<p class="fw-le-gs__foot">Hidden for you; it no longer opens by itself. <button type="button" class="button-link fw-le-gs__restore">Show it again on start</button></p>'
			: ( all ? '' : '<p class="fw-le-gs__foot"><button type="button" class="button-link fw-le-gs__hide">Hide this list</button> (the ✓ button in the toolbar keeps it)</p>' );
		$p.find( '.fw-le-gs__body' ).html( h );
	}

	// Refresh after a save in the editor, and when the person comes back from another tab (Theme Settings, Menus…).
	$( window ).on( 'focus', function () { if ( S.data ) { refresh(); } } );
	$( document ).on( 'click', '#fw-le-save', function () { window.setTimeout( refresh, 2500 ); } );

	refresh();
	window.fwLeChecklist = { open: function () { panel( true ); }, refresh: refresh };
} )( window.jQuery );
