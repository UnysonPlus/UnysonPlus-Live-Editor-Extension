<?php if ( ! defined( 'FW' ) ) die( 'Forbidden' );

/**
 * Live Editor — the Classes panel (roadmap 8f). AJAX action `fw_le_classes`:
 *
 *   op=list  → the classes, the style fields, the palette, where each class is used, and the class CSS
 *   op=save  → create or update one class (name, fields, combo base, custom CSS); returns the same as list
 *
 * The classes themselves live in Theme Settings (presets/style-classes.php); an element carries them in its
 * `style_classes` att, which the panel changes through the normal page model (one undo step, saved with the page).
 */
class FW_LE_Classes {

	public static function init() {
		add_action( 'wp_ajax_fw_le_classes', array( __CLASS__, 'ajax' ) );
	}

	public static function ajax() {
		$post_id = isset( $_POST['post_id'] ) ? (int) $_POST['post_id'] : 0;
		$nonce   = isset( $_POST['nonce'] ) ? sanitize_text_field( wp_unslash( $_POST['nonce'] ) ) : '';
		if ( ! $post_id || ! wp_verify_nonce( $nonce, 'fw-live-editor:' . $post_id ) || ! current_user_can( 'edit_post', $post_id ) ) {
			wp_send_json_error( array( 'message' => __( 'You cannot edit this page.', 'fw' ) ), 403 );
		}
		if ( ! function_exists( 'unysonplus_get_style_classes' ) ) {
			wp_send_json_error( array( 'message' => __( 'Classes need a newer Unyson+ core.', 'fw' ) ), 400 );
		}
		$op = isset( $_POST['op'] ) ? sanitize_key( wp_unslash( $_POST['op'] ) ) : 'list';
		if ( 'save' === $op ) {
			if ( ! current_user_can( 'edit_theme_options' ) ) {
				wp_send_json_error( array( 'message' => __( 'Only someone who can change Theme Settings can change a class.', 'fw' ) ), 403 );
			}
			$row = json_decode( wp_unslash( isset( $_POST['row'] ) ? (string) $_POST['row'] : '{}' ), true );
			$res = unysonplus_style_class_save(
				isset( $_POST['name'] ) ? wp_unslash( (string) $_POST['name'] ) : '',
				is_array( $row ) ? $row : array(),
				isset( $_POST['old'] ) ? wp_unslash( (string) $_POST['old'] ) : ''
			);
			if ( is_wp_error( $res ) ) {
				wp_send_json_error( array( 'message' => $res->get_error_message() ), 400 );
			}
		}
		wp_send_json_success( self::payload( 'list' === $op && ! empty( $_POST['fresh'] ) ) );
	}

	/** Everything the panel needs. */
	public static function payload( $fresh_usage = false ) {
		$classes = unysonplus_get_style_classes();
		$fields  = array();
		foreach ( unysonplus_style_class_fields() as $key => $f ) {
			$fields[] = array(
				'key'     => $key,
				'label'   => $f[0],
				'kind'    => $f[1],
				'prop'    => $f[2],
				'group'   => $f[3],
				'choices' => isset( $f[4] ) && is_array( $f[4] ) ? $f[4] : null,
				'hover'   => ! empty( $f[5] ),
			);
		}
		$list = array();
		foreach ( $classes as $slug => $c ) {
			$vals = array();
			foreach ( unysonplus_style_class_fields() as $key => $f ) {
				$v = isset( $c['raw'][ $key ] ) ? $c['raw'][ $key ] : '';
				if ( is_array( $v ) ) { // a compact colour value → palette slug or custom colour
					$p = isset( $v['predefined'] ) ? preg_replace( '/^(text|bg|background|border)-/', '', (string) $v['predefined'] ) : '';
					$v = isset( $v['custom'] ) && $v['custom'] !== '' ? (string) $v['custom'] : $p;
				}
				$vals[ $key ] = (string) $v;
			}
			$list[] = array(
				'slug'       => $slug,
				'name'       => $c['name'],
				'extends'    => $c['extends'],
				'selector'   => unysonplus_style_class_selector( $slug, $classes ),
				'values'     => $vals,
				'custom_css' => $c['custom_css'],
			);
		}
		$palette = array();
		if ( function_exists( 'unysonplus_color_preset_slug_map' ) ) {
			foreach ( unysonplus_color_preset_slug_map() as $slug => $hex ) {
				$palette[] = array( 'slug' => $slug, 'color' => $hex );
			}
		}
		$usage = array();
		foreach ( unysonplus_style_class_usage( $fresh_usage ) as $slug => $u ) {
			$pages = array();
			foreach ( $u['pages'] as $id => $title ) {
				$pages[] = array( 'id' => (int) $id, 'title' => $title !== '' ? $title : '#' . $id, 'url' => get_permalink( $id ) );
			}
			$usage[ $slug ] = array( 'elements' => (int) $u['elements'], 'pages' => $pages );
		}
		return array(
			'classes' => $list,
			'fields'  => $fields,
			'palette' => $palette,
			'usage'   => $usage,
			'css'     => unysonplus_style_classes_css( $classes ),
			'canEdit' => current_user_can( 'edit_theme_options' ),
			'settingsUrl' => admin_url( 'themes.php?page=fw-settings' ),
		);
	}
}
