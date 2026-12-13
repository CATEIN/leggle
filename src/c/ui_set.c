// Set screen: looks the set up on the phone, then offers Continue, each
// booklet, and Go to step.
#include "ui.h"
#include "comm.h"
#include "recents.h"
#include "protocol.h"
#include "cache.h"

typedef enum { SET_LOOKING, SET_READY, SET_ERROR } SetState;

static Window *s_window;
static Layer *s_layer;       // message card while looking up / on error
static MenuLayer *s_menu;
static SetState s_state;
static char s_set[10];
static char s_dictated[64];
static char s_name[40];
static char s_info[32];
static char s_status[48];
static char s_error[64];
static int s_booklets;
static char s_cache_owner[10];  // set whose steps are in the watch cache

static void lookup(void) {
  s_state = SET_LOOKING;
  snprintf(s_status, sizeof(s_status), "%s", comm_phone_ready() ? "Asking LEGO..." : "Waiting for phone...");
  comm_lookup(s_set[0] ? s_set : NULL, s_dictated[0] ? s_dictated : NULL);
  layer_set_hidden(menu_layer_get_layer(s_menu), true);
  layer_set_hidden(s_layer, false);
  layer_mark_dirty(s_layer);
}

// --------------------------------------------------------------- menu rows

enum { ROW_CONTINUE, ROW_BOOKLET, ROW_GOTO };

static bool has_progress(void) {
  const Recent *r = recents_find(s_set);
  return r && r->loc != LOC_NONE;
}

static int row_kind(int row, int *booklet) {
  if (has_progress()) {
    if (row == 0) {
      return ROW_CONTINUE;
    }
    row--;
  }
  if (row < s_booklets) {
    *booklet = row;
    return ROW_BOOKLET;
  }
  return ROW_GOTO;
}

static uint16_t num_rows(MenuLayer *m, uint16_t section, void *ctx) {
  return (has_progress() ? 1 : 0) + s_booklets + 1;
}

static int16_t header_height(MenuLayer *m, uint16_t section, void *ctx) {
  return PBL_IF_ROUND_ELSE(44, 40);
}

static void draw_header(GContext *ctx, const Layer *cell, uint16_t section, void *data) {
  GRect b = layer_get_bounds(cell);
  graphics_context_set_text_color(ctx, GColorBlack);
  GRect r = GRect(PBL_IF_ROUND_ELSE(24, 4), 0, b.size.w - PBL_IF_ROUND_ELSE(48, 8), 22);
  graphics_draw_text(ctx, s_name, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD), r,
                     GTextOverflowModeTrailingEllipsis, PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft), NULL);
  r.origin.y += 19;
  r.size.h = 18;
  graphics_draw_text(ctx, s_info, fonts_get_system_font(FONT_KEY_GOTHIC_14), r, GTextOverflowModeTrailingEllipsis,
                     PBL_IF_ROUND_ELSE(GTextAlignmentCenter, GTextAlignmentLeft), NULL);
}

static void draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *data) {
  int booklet = 0;
  char title[24];
  switch (row_kind(idx->row, &booklet)) {
    case ROW_CONTINUE: {
      const Recent *r = recents_find(s_set);
      menu_cell_basic_draw(ctx, cell, "Continue", r ? r->label : "", NULL);
      break;
    }
    case ROW_BOOKLET:
      snprintf(title, sizeof(title), "Booklet %d", booklet + 1);
      menu_cell_basic_draw(ctx, cell, title, s_booklets > 1 ? "Start of booklet" : "Start building", NULL);
      break;
    default:
      menu_cell_basic_draw(ctx, cell, "Go to step...", "By step number", NULL);
      break;
  }
}

static void goto_entered(const char *digits, void *ctx) {
  ui_step_push(s_set, STEP_START_NUMBER, atoi(digits));
}

static void select_row(MenuLayer *m, MenuIndex *idx, void *ctx) {
  int booklet = 0;
  switch (row_kind(idx->row, &booklet)) {
    case ROW_CONTINUE:
      ui_step_push(s_set, STEP_START_LOC, recents_find(s_set)->loc);
      break;
    case ROW_BOOKLET:
      ui_step_push(s_set, STEP_START_BOOKLET, booklet);
      break;
    default: {
      const Recent *r = recents_find(s_set);
      char initial[8] = "1";
      if (r && r->label[0]) {
        // "Step 63" -> "63"
        const char *p = r->label;
        while (*p && (*p < '0' || *p > '9')) {
          p++;
        }
        if (*p) {
          strncpy(initial, p, sizeof(initial) - 1);
        }
      }
      ui_number_push("Go to step", initial, 4, goto_entered, NULL);
      break;
    }
  }
}

// ------------------------------------------------------------- comm events

static void on_ready(void) {
  if (s_state == SET_LOOKING) {
    snprintf(s_status, sizeof(s_status), "Asking LEGO...");
    layer_mark_dirty(s_layer);
  }
}

static void on_set_info(const char *set, const char *name, const char *year, int pieces, int booklets,
                        int32_t progress, const char *label) {
  if (s_state != SET_LOOKING) {
    return;
  }
  strncpy(s_set, set, sizeof(s_set) - 1);
  strncpy(s_name, name, sizeof(s_name) - 1);
  snprintf(s_info, sizeof(s_info), "#%s · %s · %d pcs", set, year, pieces);
  s_booklets = booklets;
  recents_touch(s_set, name, booklets);
  // The phone remembers progress too (e.g. after reinstalling the app).
  const Recent *r = recents_find(s_set);
  if (r && r->loc == LOC_NONE && progress != LOC_NONE) {
    recents_set_progress(s_set, progress, label);
  }
  if (strcmp(s_cache_owner, s_set) != 0) {
    cache_clear();
    strncpy(s_cache_owner, s_set, sizeof(s_cache_owner) - 1);
  }
  s_state = SET_READY;
  layer_set_hidden(s_layer, true);
  layer_set_hidden(menu_layer_get_layer(s_menu), false);
  menu_layer_set_click_config_onto_window(s_menu, s_window);
  menu_layer_reload_data(s_menu);
  menu_layer_set_selected_index(s_menu, MenuIndex(0, 0), MenuRowAlignNone, false);
}

static void on_status(const char *text, uint8_t purpose) {
  if (s_state == SET_LOOKING) {
    strncpy(s_status, text, sizeof(s_status) - 1);
    layer_mark_dirty(s_layer);
  }
}

static void on_error(int code, const char *text, uint8_t purpose, int dir) {
  if (s_state != SET_LOOKING) {
    return;
  }
  s_state = SET_ERROR;
  snprintf(s_error, sizeof(s_error), "%s", text && text[0] ? text : "Lookup failed");
  vibes_short_pulse();
  layer_mark_dirty(s_layer);
}

static void update(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  char title[24];
  if (s_state == SET_ERROR) {
    ui_draw_card(ctx, b, "Sorry", s_error, -1);
    graphics_context_set_text_color(ctx, GColorBlack);
    GRect a = ui_inset_for_round(b, 2);
    graphics_draw_text(ctx, "Select: try again", fonts_get_system_font(FONT_KEY_GOTHIC_14),
                       GRect(a.origin.x, a.origin.y + a.size.h - 18, a.size.w, 18), GTextOverflowModeTrailingEllipsis,
                       GTextAlignmentCenter, NULL);
    return;
  }
  snprintf(title, sizeof(title), "%s", s_set[0] ? s_set : "Listening");
  ui_draw_card(ctx, b, title, s_status, -1);
}

static void card_select(ClickRecognizerRef r, void *ctx) {
  if (s_state == SET_ERROR) {
    lookup();
  }
}

static void card_click_config(void *ctx) {
  window_single_click_subscribe(BUTTON_ID_SELECT, card_select);
}

static const CommHandlers s_comm = {
  .ready = on_ready,
  .set_info = on_set_info,
  .status = on_status,
  .error = on_error,
};

static void window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  GRect b = layer_get_bounds(root);
  s_menu = menu_layer_create(b);
  menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks){
    .get_num_rows = num_rows,
    .get_header_height = header_height,
    .draw_header = draw_header,
    .draw_row = draw_row,
    .select_click = select_row,
  });
#ifdef PBL_COLOR
  menu_layer_set_highlight_colors(s_menu, GColorRed, GColorWhite);
#endif
  layer_add_child(root, menu_layer_get_layer(s_menu));
  s_layer = layer_create(b);
  layer_set_update_proc(s_layer, update);
  layer_add_child(root, s_layer);
}

static void window_appear(Window *w) {
  comm_set_handlers(&s_comm);
  if (s_state == SET_READY) {
    menu_layer_set_click_config_onto_window(s_menu, w);
    menu_layer_reload_data(s_menu);
  } else {
    window_set_click_config_provider(w, card_click_config);
  }
}

static void window_unload(Window *w) {
  comm_set_handlers(NULL);
  menu_layer_destroy(s_menu);
  layer_destroy(s_layer);
  window_destroy(w);
  s_window = NULL;
}

void ui_set_push(const char *set, const char *dictated) {
  if (s_window) {
    window_stack_remove(s_window, false);
  }
  memset(s_set, 0, sizeof(s_set));
  memset(s_dictated, 0, sizeof(s_dictated));
  memset(s_name, 0, sizeof(s_name));
  s_booklets = 0;
  if (set) {
    strncpy(s_set, set, sizeof(s_set) - 1);
  }
  if (dictated) {
    strncpy(s_dictated, dictated, sizeof(s_dictated) - 1);
  }
  const Recent *r = set ? recents_find(set) : NULL;
  if (r) {
    strncpy(s_name, r->name, sizeof(s_name) - 1);
  }
  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = window_load, .appear = window_appear, .unload = window_unload});
  window_stack_push(s_window, true);
  lookup();
}
