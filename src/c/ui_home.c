// Home menu: find a set by voice or number, or reopen a recent one.
#include "ui.h"
#include "recents.h"
#include "protocol.h"

static Window *s_window;
static MenuLayer *s_menu;
#if defined(PBL_MICROPHONE)
static DictationSession *s_dictation;
#endif

enum { ROW_SPEAK, ROW_TYPE, ACTION_ROWS };

static int action_rows(void) {
  return PBL_IF_MICROPHONE_ELSE(2, 1);
}

static int action_kind(int row) {
#if defined(PBL_MICROPHONE)
  return row;
#else
  return ROW_TYPE + row;
#endif
}

static uint16_t num_sections(MenuLayer *m, void *ctx) {
  return recents_count() ? 2 : 1;
}

static uint16_t num_rows(MenuLayer *m, uint16_t section, void *ctx) {
  return section == 0 ? action_rows() : recents_count();
}

static int16_t header_height(MenuLayer *m, uint16_t section, void *ctx) {
  return PBL_IF_ROUND_ELSE(section == 0 ? 0 : MENU_CELL_BASIC_HEADER_HEIGHT, MENU_CELL_BASIC_HEADER_HEIGHT);
}

static void draw_header(GContext *ctx, const Layer *cell, uint16_t section, void *data) {
  menu_cell_basic_header_draw(ctx, cell, section == 0 ? "LEGO Instructions" : "Recent sets");
}

static void draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *data) {
  if (idx->section == 0) {
    if (action_kind(idx->row) == ROW_SPEAK) {
      menu_cell_basic_draw(ctx, cell, "Speak set no.", "Say e.g. \"42100\"", NULL);
    } else {
      menu_cell_basic_draw(ctx, cell, "Enter set no.", "Digit by digit", NULL);
    }
    return;
  }
  const Recent *r = recents_get(idx->row);
  if (!r) {
    return;
  }
  char title[20];
  snprintf(title, sizeof(title), "%s", r->set);
  char sub[64];
  if (r->loc != LOC_NONE && r->label[0]) {
    snprintf(sub, sizeof(sub), "%s · %s", r->label, r->name);
  } else {
    snprintf(sub, sizeof(sub), "%s", r->name[0] ? r->name : "Not started");
  }
  menu_cell_basic_draw(ctx, cell, title, sub, NULL);
}

static void typed(const char *digits, void *ctx) {
  ui_set_push(digits, NULL);
}

#if defined(PBL_MICROPHONE)
static void dictated(DictationSession *session, DictationSessionStatus status, char *text, void *ctx) {
  if (status == DictationSessionStatusSuccess && text && text[0]) {
    ui_set_push(NULL, text);
  }
}
#endif

static void select_row(MenuLayer *m, MenuIndex *idx, void *ctx) {
  if (idx->section == 1) {
    const Recent *r = recents_get(idx->row);
    if (r) {
      ui_set_push(r->set, NULL);
    }
    return;
  }
  if (action_kind(idx->row) == ROW_SPEAK) {
#if defined(PBL_MICROPHONE)
    if (!s_dictation) {
      s_dictation = dictation_session_create(64, dictated, NULL);
    }
    if (s_dictation) {
      dictation_session_enable_confirmation(s_dictation, true);
      dictation_session_start(s_dictation);
    }
#endif
    return;
  }
  const Recent *last = recents_get(0);
  ui_number_push("Set number", last ? last->set : "42100", 7, typed, NULL);
}

static void select_long(MenuLayer *m, MenuIndex *idx, void *ctx) {
  // Long press on a recent set forgets it.
  if (idx->section == 1) {
    const Recent *r = recents_get(idx->row);
    if (r) {
      char set[10];
      strncpy(set, r->set, sizeof(set));
      recents_remove(set);
      menu_layer_reload_data(s_menu);
      vibes_short_pulse();
    }
  }
}

static void window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks){
    .get_num_sections = num_sections,
    .get_num_rows = num_rows,
    .get_header_height = header_height,
    .draw_header = draw_header,
    .draw_row = draw_row,
    .select_click = select_row,
    .select_long_click = select_long,
  });
#ifdef PBL_COLOR
  menu_layer_set_highlight_colors(s_menu, GColorRed, GColorWhite);
#endif
  menu_layer_set_click_config_onto_window(s_menu, w);
  layer_add_child(root, menu_layer_get_layer(s_menu));
}

static void window_appear(Window *w) {
  // Recents may have changed while another screen was open.
  menu_layer_reload_data(s_menu);
}

static void window_unload(Window *w) {
  menu_layer_destroy(s_menu);
#if defined(PBL_MICROPHONE)
  if (s_dictation) {
    dictation_session_destroy(s_dictation);
    s_dictation = NULL;
  }
#endif
}

void ui_home_push(void) {
  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = window_load, .appear = window_appear, .unload = window_unload});
  window_stack_push(s_window, true);
}
