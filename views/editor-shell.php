<?php if ( ! defined( 'FW' ) ) {
	die( 'Forbidden' );
}

/**
 * The Live Editor "shell" document.
 *
 * Rendered instead of the theme template when a builder page is opened with
 * `?fw-live-editor=1` (see FW_Extension_Live_Editor::_filter_template_include()).
 * It is a minimal, self-contained HTML document — deliberately NOT the theme
 * header/footer — whose only job is to host the editor chrome and embed the
 * live page in an isolated <iframe>. All editor styling/behaviour is enqueued
 * onto this document; the iframe loads the real page untouched.
 *
 * @var WP_Post $fw_le_post resolved below
 */

$fw_le_post = get_queried_object();

if ( ! $fw_le_post instanceof WP_Post ) {
	// Guard: should never happen (the boot guard already vetted this), but bail
	// to the home page rather than render a broken shell.
	wp_safe_redirect( home_url( '/' ) );
	exit;
}

/** @var FW_Extension_Live_Editor $fw_le_ext */
$fw_le_ext       = fw_ext( 'live-editor' );
$fw_le_frame_url = $fw_le_ext ? $fw_le_ext->get_frame_url( $fw_le_post ) : get_permalink( $fw_le_post );

// Never let a browser (or proxy) reuse a stale editor shell: the shell inlines
// the localized config + versioned asset URLs, so a cached shell can silently
// run an older editor (e.g. missing the Templates button). Force revalidation.
nocache_headers();

?><!doctype html>
<html <?php language_attributes(); ?> class="fw-live-editor-html">
<head>
	<meta charset="<?php bloginfo( 'charset' ); ?>">
	<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
	<title><?php
		/* translators: %s: page title being edited */
		echo esc_html( sprintf( __( 'Live Editor — %s', 'fw' ), get_the_title( $fw_le_post ) ) );
	?></title>
	<?php
	// The framework's options runtime (fw.js) calls `ajaxurl` when rendering option
	// HTML — a global that only exists in wp-admin. Define it before any framework
	// script runs so the options modal works on this front-end shell.
	?>
	<script>window.ajaxurl = window.ajaxurl || <?php echo wp_json_encode( admin_url( 'admin-ajax.php' ) ); ?>;</script>
	<?php
	// Some hosts / extensions globally patch addEventListener to force
	// `passive: true`, which silently breaks `preventDefault()` for clicks, form
	// submits and pointer drags — e.g. the icon picker's Save submit reloads
	// instead of applying, and panel drags warn. Interactive events are
	// non-passive by default anyway, so restore that. Printed before wp_head() so
	// this wrapper sits closest to native (any later patcher wraps it, and our
	// passive:false has the final say).
	?>
	<script>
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
	</script>
	<?php wp_head(); ?>
</head>
<body class="fw-live-editor-shell admin-color-fresh">

	<div id="fw-live-editor-app" class="fw-le-app">

		<header id="fw-le-toolbar" class="fw-le-toolbar">
			<div class="fw-le-toolbar__group fw-le-toolbar__group--left">
				<span class="fw-le-brand">
					<img src="<?php echo esc_url( $fw_le_ext ? $fw_le_ext->get_declared_URI( '/static/img/unysonplus-logo.png' ) : '' ); ?>" alt="UnysonPlus" />
				</span>
				<span class="fw-le-doc-title"><?php echo esc_html( get_the_title( $fw_le_post ) ); ?></span>
			</div>

			<div class="fw-le-toolbar__group fw-le-toolbar__group--center">
				<?php
				/* Preview devices (roadmap 8e): Fit fills the canvas (the default; the option tabs follow the tier its
				 * real width falls in), then one fixed frame per screen size this site edits (breakpoints.php):
				 * Full HD 1920 / Wide 1440 with More Screen Sizes, Large desktop 1280, Desktop 1024, Tablet 768,
				 * Phone landscape 667 with More Screen Sizes, Phone 375. A frame wider than the canvas is zoomed to fit. */
				$fw_le_active  = function_exists( 'fw_breakpoints_active' ) ? fw_breakpoints_active() : array( 'base', 'md', 'lg', 'xl' );
				$fw_le_devices = array(
					array( 'desktop',   '',     0,    'editor-expand', '', __( 'Fit the window', 'fw' ) ),
					array( 'fullhd',    'xxxl', 1920, 'desktop',    'HD', __( 'Full HD (1920px)', 'fw' ) ),
					array( 'wide',      'xxl',  1440, 'desktop',    'W',  __( 'Wide (1440px)', 'fw' ) ),
					array( 'large',     'xl',   1280, 'desktop',    'L',  __( 'Large desktop (1280px)', 'fw' ) ),
					array( 'laptop',    'lg',   1024, 'laptop',     '',   __( 'Desktop (1024px)', 'fw' ) ),
					array( 'tablet',    'md',   768,  'tablet',     '',   __( 'Tablet (768px)', 'fw' ) ),
					array( 'landscape', 'sm',   667,  'smartphone', '',   __( 'Phone landscape (667px)', 'fw' ) ),
					array( 'mobile',    'base', 375,  'smartphone', '',   __( 'Phone (375px)', 'fw' ) ),
				);
				?>
				<div id="fw-le-devices" class="fw-le-devices" role="group" aria-label="<?php echo esc_attr__( 'Preview device', 'fw' ); ?>">
					<?php
					$fw_le_btn = function ( $d, $in_menu ) {
						?>
						<button type="button" class="fw-le-device<?php echo $d[0] === 'desktop' && ! $in_menu ? ' is-active' : ''; ?><?php echo $in_menu ? ' fw-le-device--menu' : ''; ?>" data-device="<?php echo esc_attr( $d[0] ); ?>" data-tier="<?php echo esc_attr( $d[1] ); ?>" data-width="<?php echo (int) $d[2]; ?>" title="<?php echo esc_attr( $d[5] ); ?>"<?php echo $in_menu ? ' role="menuitemradio"' : ' aria-label="' . esc_attr( $d[5] ) . '"'; ?>>
							<span class="dashicons dashicons-<?php echo esc_attr( $d[3] ); ?><?php echo $d[0] === 'landscape' ? ' fw-le-device__turned' : ''; ?>"></span><?php if ( $d[4] !== '' && ! $in_menu ) : ?><small class="fw-le-device__badge" aria-hidden="true"><?php echo esc_html( $d[4] ); ?></small><?php endif; ?><?php if ( $in_menu ) : ?><span class="fw-le-device__label"><?php echo esc_html( $d[5] ); ?></span><?php endif; ?>
						</button>
						<?php
					};
					// The row keeps Fit / Tablet / Phone; every size this site edits is in the Screen sizes menu.
					foreach ( $fw_le_devices as $d ) {
						if ( in_array( $d[0], array( 'desktop', 'tablet', 'mobile' ), true ) ) { $fw_le_btn( $d, false ); }
					}
					?>
					<span class="fw-le-devices__more">
						<button type="button" class="fw-le-devices__toggle" aria-haspopup="menu" aria-expanded="false" title="<?php echo esc_attr__( 'Screen sizes', 'fw' ); ?>" aria-label="<?php echo esc_attr__( 'Screen sizes', 'fw' ); ?>"><span class="dashicons dashicons-arrow-down-alt2"></span></button>
						<span class="fw-le-devices__menu" role="menu" hidden>
							<?php foreach ( $fw_le_devices as $d ) {
								if ( $d[0] === 'desktop' || ( $d[1] !== '' && ! in_array( $d[1], $fw_le_active, true ) ) ) { continue; }
								$fw_le_btn( $d, true );
							} ?>
						</span>
					</span>
				</div>
				<?php /* Edit / Preview: Edit keeps the page still so it is easy to select and change; Preview
				 * plays it exactly as a visitor sees it (every animation, scroll effect and hover), with the
				 * unsaved changes. */ ?>
				<div id="fw-le-modes" class="fw-le-devices fw-le-modes" role="group" aria-label="<?php echo esc_attr__( 'Mode', 'fw' ); ?>">
					<button type="button" class="fw-le-device fw-le-mode is-active" data-mode="edit" aria-pressed="true" title="<?php echo esc_attr__( 'Edit: the page holds still so you can select and change things', 'fw' ); ?>">
						<span class="dashicons dashicons-edit"></span><span class="fw-le-mode__lbl"><?php echo esc_html__( 'Edit', 'fw' ); ?></span>
					</button>
					<button type="button" class="fw-le-device fw-le-mode" data-mode="preview" aria-pressed="false" title="<?php echo esc_attr__( 'Preview: play the page as a visitor sees it (animations, scroll effects, hover), with your unsaved changes', 'fw' ); ?>">
						<span class="dashicons dashicons-controls-play"></span><span class="fw-le-mode__lbl"><?php echo esc_html__( 'Preview', 'fw' ); ?></span>
					</button>
					<button type="button" id="fw-le-play" class="fw-le-device fw-le-mode fw-le-play" disabled title="<?php echo esc_attr__( 'Play the selected element right where it is, as a visitor sees it, with your unsaved changes (select an element first)', 'fw' ); ?>">
						<span class="dashicons dashicons-video-alt3"></span><span class="fw-le-mode__lbl"><?php echo esc_html__( 'Play', 'fw' ); ?></span>
					</button>
				</div>
			</div>

			<div class="fw-le-toolbar__group fw-le-toolbar__group--right">
				<span id="fw-le-status" class="fw-le-status" data-state="connecting">
					<?php echo esc_html__( 'Connecting…', 'fw' ); ?>
				</span>
				<button type="button" id="fw-le-undo" class="fw-le-btn fw-le-btn--icon fw-le-btn--ghost" title="<?php echo esc_attr__( 'Undo (Ctrl+Z)', 'fw' ); ?>" disabled>
					<span class="dashicons dashicons-undo"></span>
				</button>
				<button type="button" id="fw-le-redo" class="fw-le-btn fw-le-btn--icon fw-le-btn--ghost" title="<?php echo esc_attr__( 'Redo (Ctrl+Y)', 'fw' ); ?>" disabled>
					<span class="dashicons dashicons-redo"></span>
				</button>
				<button type="button" id="fw-le-backend" class="fw-le-btn fw-le-btn--icon fw-le-btn--ghost" title="<?php echo esc_attr__( 'Edit in the backend builder', 'fw' ); ?>">
					<span class="dashicons dashicons-layout"></span>
				</button>
				<button type="button" id="fw-le-preview" class="fw-le-btn fw-le-btn--icon fw-le-btn--ghost" title="<?php echo esc_attr__( 'Open the saved page in a new tab', 'fw' ); ?>">
					<span class="dashicons dashicons-visibility"></span>
				</button>
				<button type="button" id="fw-le-exit" class="fw-le-btn fw-le-btn--ghost">
					<span class="dashicons dashicons-no-alt"></span>
					<?php echo esc_html__( 'Exit', 'fw' ); ?>
				</button>
				<button type="button" id="fw-le-save" class="fw-le-btn fw-le-btn--primary" disabled>
					<span class="dashicons dashicons-saved"></span>
					<?php echo esc_html__( 'Save', 'fw' ); ?>
				</button>
			</div>
		</header>

		<main id="fw-le-canvas" class="fw-le-canvas">
			<iframe
				id="fw-le-frame"
				name="fw-le-frame"
				class="fw-le-frame"
				src="<?php echo esc_url( $fw_le_frame_url ); ?>"
				title="<?php echo esc_attr__( 'Live page canvas', 'fw' ); ?>"></iframe>
		</main>

	</div>

	<?php wp_footer(); ?>
</body>
</html>
