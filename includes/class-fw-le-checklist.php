<?php if ( ! defined( 'FW' ) ) die( 'Forbidden' );

/**
 * Live Editor — the "Get started" checklist (roadmap 8i).
 *
 * A short list of what a new site needs (logo, colours, fonts, menu, a first page, a home page, its name for search
 * engines, and going live), each item ticked by checking the site itself, so it ticks off as the work is done anywhere
 * (Theme Settings, the Customizer, the Live Editor, the AI Assistant). AJAX action `fw_le_checklist`:
 *
 *   op=status   → { items: [ { id, label, hint, done, url, cta } ], done, total, dismissed }
 *   op=dismiss  → hide it for this user (op=restore brings it back)
 *
 * Every check is a cheap raw read (no option-type schema loads). Filter `fw_le_checklist_items` adds or changes items:
 * each is [ id, label, hint, done (bool), url, cta ].
 */
class FW_LE_Checklist {

	const DISMISSED = 'fw_le_checklist_dismissed';

	public static function init() {
		add_action( 'wp_ajax_fw_le_checklist', array( __CLASS__, 'ajax' ) );
	}

	public static function ajax() {
		$post_id = isset( $_POST['post_id'] ) ? (int) $_POST['post_id'] : 0;
		$nonce   = isset( $_POST['nonce'] ) ? sanitize_text_field( wp_unslash( $_POST['nonce'] ) ) : '';
		if ( ! $post_id || ! wp_verify_nonce( $nonce, 'fw-live-editor:' . $post_id ) || ! current_user_can( 'edit_post', $post_id ) ) {
			wp_send_json_error( array( 'message' => __( 'You cannot edit this page.', 'fw' ) ), 403 );
		}
		$op = isset( $_POST['op'] ) ? sanitize_key( wp_unslash( $_POST['op'] ) ) : 'status';
		if ( 'dismiss' === $op ) {
			update_user_meta( get_current_user_id(), self::DISMISSED, 1 );
		} elseif ( 'restore' === $op ) {
			delete_user_meta( get_current_user_id(), self::DISMISSED );
		}
		wp_send_json_success( self::status() );
	}

	/** A raw Theme Settings value (no schema load), or $default. */
	private static function ts( $key, $default = null ) {
		if ( function_exists( 'unysonplus_preset_store_get' ) ) {
			return unysonplus_preset_store_get( $key, $default );
		}
		return $default;
	}

	/** The items with their state. */
	public static function status() {
		$admin = current_user_can( 'edit_theme_options' );
		$ts    = admin_url( 'themes.php?page=fw-settings' );

		// Logo: WordPress's own custom logo, or the theme's header logo image or text logo.
		$logo = (bool) get_theme_mod( 'custom_logo' );
		if ( ! $logo && function_exists( 'unysonplus_identity_get_id' ) ) {
			$logo = (bool) unysonplus_identity_get_id( 'image' );
		}
		if ( ! $logo ) {
			$hl   = self::ts( 'header_logo', array() );
			$logo = is_array( $hl ) && ! empty( $hl['logo_type']['simple']['image'] );
		}

		// Colours: the palette differs from the starter one.
		$colors  = self::ts( 'theme_colors', null );
		$default = function_exists( 'unysonplus_default_color_presets' ) ? unysonplus_default_color_presets() : array();
		$norm    = function ( $list ) {
			$out = array();
			foreach ( (array) $list as $r ) {
				if ( is_array( $r ) && ! empty( $r['name'] ) ) { $out[ strtolower( (string) $r['name'] ) ] = strtolower( (string) ( $r['color'] ?? '' ) ); }
			}
			ksort( $out );
			return $out;
		};
		$colors_done = is_array( $colors ) && $colors && $norm( $colors ) !== $norm( $default );

		// Fonts: a heading or body font chosen in Theme Settings → Typography.
		$typo       = self::ts( 'typography', array() );
		$fonts_done = is_array( $typo ) && ( ! empty( $typo['heading_font']['family'] ) || ! empty( $typo['body']['family'] ) );

		// Menu: a menu assigned to a theme location.
		$menu_done = (bool) array_filter( (array) get_nav_menu_locations() );

		// A first page built with the page builder (not the sample page).
		global $wpdb;
		$built = (int) $wpdb->get_var( $wpdb->prepare(
			"SELECT COUNT(*) FROM {$wpdb->posts} p JOIN {$wpdb->postmeta} m ON m.post_id = p.ID AND m.meta_key = %s
			 WHERE p.post_type = 'page' AND p.post_status = 'publish' AND p.post_name <> 'sample-page' AND m.meta_value NOT IN ('', '[]')",
			'fw:opt:ext:pb:page-builder:json'
		) );

		// Home page: a static front page that is published.
		$front     = (int) get_option( 'page_on_front' );
		$home_done = 'page' === get_option( 'show_on_front' ) && $front && 'publish' === get_post_status( $front );

		// Name and description: the site title and tagline set (not the install defaults).
		$name      = trim( (string) get_option( 'blogname' ) );
		$tag       = trim( (string) get_option( 'blogdescription' ) );
		$seo_done  = '' !== $name && ! in_array( $name, array( 'My WordPress Website', 'My Blog' ), true )
			&& '' !== $tag && 'Just another WordPress site' !== $tag;

		// Live: search engines allowed and the maintenance page off.
		$maint     = self::ts( 'misc_maintenance', array() );
		$maint_on  = is_array( $maint ) && isset( $maint['maintenance_enabled'] ) && in_array( $maint['maintenance_enabled'], array( 'yes', true, '1' ), true );
		$live_done = '1' === (string) get_option( 'blog_public', '1' ) && ! $maint_on;

		$items = array(
			array( 'logo', __( 'Add your logo', 'fw' ), __( 'It appears in the header and as the site icon.', 'fw' ), $logo, $admin ? $ts : '', __( 'Theme Settings → Header', 'fw' ) ),
			array( 'colors', __( 'Pick your colours', 'fw' ), __( 'Change the palette: every button, link and band follows it.', 'fw' ), $colors_done, $admin ? $ts : '', __( 'Theme Settings → Components → Color Presets', 'fw' ) ),
			array( 'fonts', __( 'Choose your fonts', 'fw' ), __( 'A heading font and a body font.', 'fw' ), $fonts_done, $admin ? $ts : '', __( 'Theme Settings → General → Typography', 'fw' ) ),
			array( 'menu', __( 'Set up the menu', 'fw' ), __( 'Add your pages to a menu and give it a place in the header.', 'fw' ), $menu_done, $admin ? admin_url( 'nav-menus.php' ) : '', __( 'Appearance → Menus', 'fw' ) ),
			array( 'page', __( 'Build your first page', 'fw' ), __( 'Publish a page made with the builder (you are in the Live Editor: add a section and publish).', 'fw' ), $built > 0, admin_url( 'post-new.php?post_type=page' ), __( 'Add a page', 'fw' ) ),
			array( 'home', __( 'Choose the home page', 'fw' ), __( 'Show one of your pages when visitors open the site.', 'fw' ), $home_done, $admin ? admin_url( 'options-reading.php' ) : '', __( 'Settings → Reading', 'fw' ) ),
			array( 'seo', __( 'Name the site for search engines', 'fw' ), __( 'A site title and a one-line tagline: search results and shared links show them.', 'fw' ), $seo_done, $admin ? admin_url( 'options-general.php' ) : '', __( 'Settings → General', 'fw' ) ),
			array( 'live', __( 'Go live', 'fw' ), __( 'Let search engines in, and turn off the maintenance page when you are ready.', 'fw' ), $live_done, $admin ? admin_url( 'options-reading.php' ) : '', __( 'Settings → Reading', 'fw' ) ),
		);
		$items = (array) apply_filters( 'fw_le_checklist_items', $items );

		$out  = array();
		$done = 0;
		foreach ( $items as $i ) {
			if ( ! is_array( $i ) || count( $i ) < 4 ) {
				continue;
			}
			$d     = (bool) $i[3];
			$done += $d ? 1 : 0;
			$out[] = array(
				'id'    => sanitize_key( $i[0] ),
				'label' => (string) $i[1],
				'hint'  => (string) $i[2],
				'done'  => $d,
				'url'   => isset( $i[4] ) ? esc_url_raw( (string) $i[4] ) : '',
				'cta'   => isset( $i[5] ) ? (string) $i[5] : '',
			);
		}
		return array(
			'items'     => $out,
			'done'      => $done,
			'total'     => count( $out ),
			'dismissed' => (bool) get_user_meta( get_current_user_id(), self::DISMISSED, true ),
		);
	}
}
