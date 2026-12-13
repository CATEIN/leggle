// Digit-by-digit number entry.
#include "ui.h"

#define MAX_DIGITS 7
#define BLANK 10

typedef struct {
  Window *window;
  Layer *layer;
  char title[24];
  int8_t digits[MAX_DIGITS];
  int max;
  int cursor;
  NumberCallback cb;
  void *ctx;
} NumberUI;

static NumberUI *ui_of(Window *w) {
  return window_get_user_data(w);
}

static void finish(NumberUI *ui) {
  char out[MAX_DIGITS + 1];
  int n = 0;
  for (int i = 0; i < ui->max && ui->digits[i] != BLANK; i++) {
    out[n++] = '0' + ui->digits[i];
  }
  out[n] = 0;
  if (n == 0) {
    return;  // nothing entered
  }
  NumberCallback cb = ui->cb;
  void *ctx = ui->ctx;
  window_stack_remove(ui->window, false);
  cb(out, ctx);
}

static void update(Layer *layer, GContext *ctx) {
  NumberUI *ui = *(NumberUI **)layer_get_data(layer);
  GRect b = layer_get_bounds(layer);
  GRect area = ui_inset_for_round(b, 4);
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, ui->title, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(area.origin.x, area.origin.y, area.size.w, 28), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);

  GFont df = fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD);
  int cell = (area.size.w - 4) / ui->max;
  if (cell > 24) {
    cell = 24;
  }
  int total = cell * ui->max;
  int x0 = b.size.w / 2 - total / 2;
  int y = b.size.h / 2 - 20;
  for (int i = 0; i < ui->max; i++) {
    GRect r = GRect(x0 + i * cell, y, cell - 2, 36);
    char s[2] = {ui->digits[i] == BLANK ? '-' : (char)('0' + ui->digits[i]), 0};
    if (i == ui->cursor) {
      graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorRed, GColorBlack));
      graphics_fill_rect(ctx, r, 3, GCornersAll);
      graphics_context_set_text_color(ctx, GColorWhite);
    } else {
      graphics_context_set_text_color(ctx, ui->digits[i] == BLANK ? GColorDarkGray : GColorBlack);
    }
    graphics_draw_text(ctx, s, df, GRect(r.origin.x, r.origin.y - 1, r.size.w, 34), GTextOverflowModeFill,
                       GTextAlignmentCenter, NULL);
  }
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, "Hold select when done", fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(area.origin.x, y + 44, area.size.w, 18), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
}

static void change(NumberUI *ui, int delta) {
  int v = ui->digits[ui->cursor] + delta;
  // Cycle 0..9, plus blank ("-", ends the number) except on the first digit.
  int lo = 0, hi = ui->cursor == 0 ? 9 : BLANK;
  if (v > hi) {
    v = lo;
  }
  if (v < lo) {
    v = hi;
  }
  ui->digits[ui->cursor] = v;
  layer_mark_dirty(ui->layer);
}

static void up_click(ClickRecognizerRef r, void *ctx) {
  change(ui_of(ctx), 1);
}

static void down_click(ClickRecognizerRef r, void *ctx) {
  change(ui_of(ctx), -1);
}

static void select_click(ClickRecognizerRef r, void *ctx) {
  NumberUI *ui = ui_of(ctx);
  if (ui->digits[ui->cursor] == BLANK || ui->cursor == ui->max - 1) {
    finish(ui);
    return;
  }
  ui->cursor++;
  if (ui->digits[ui->cursor] == BLANK) {
    ui->digits[ui->cursor] = 0;
  }
  layer_mark_dirty(ui->layer);
}

static void select_long(ClickRecognizerRef r, void *ctx) {
  // Done: the number shown (digits up to the first blank).
  finish(ui_of(ctx));
}

static void back_click(ClickRecognizerRef r, void *ctx) {
  NumberUI *ui = ui_of(ctx);
  if (ui->cursor == 0) {
    window_stack_remove(ui->window, true);
    return;
  }
  ui->cursor--;
  layer_mark_dirty(ui->layer);
}

static void click_config(void *ctx) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 120, up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 120, down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, select_long, NULL);
  window_single_click_subscribe(BUTTON_ID_BACK, back_click);
}

static void window_load(Window *w) {
  NumberUI *ui = ui_of(w);
  Layer *root = window_get_root_layer(w);
  ui->layer = layer_create_with_data(layer_get_bounds(root), sizeof(NumberUI *));
  *(NumberUI **)layer_get_data(ui->layer) = ui;
  layer_set_update_proc(ui->layer, update);
  layer_add_child(root, ui->layer);
}

static void window_unload(Window *w) {
  NumberUI *ui = ui_of(w);
  layer_destroy(ui->layer);
  window_destroy(w);
  free(ui);
}

void ui_number_push(const char *title, const char *initial, int max_digits, NumberCallback cb, void *ctx) {
  NumberUI *ui = calloc(1, sizeof(NumberUI));
  if (!ui) {
    return;
  }
  strncpy(ui->title, title, sizeof(ui->title) - 1);
  ui->max = max_digits > MAX_DIGITS ? MAX_DIGITS : max_digits;
  ui->cb = cb;
  ui->ctx = ctx;
  for (int i = 0; i < ui->max; i++) {
    char c = initial && (int)strlen(initial) > i ? initial[i] : 0;
    ui->digits[i] = (c >= '0' && c <= '9') ? c - '0' : (i == 0 ? 0 : BLANK);
  }
  ui->window = window_create();
  window_set_user_data(ui->window, ui);
  window_set_click_config_provider_with_context(ui->window, click_config, ui->window);
  window_set_window_handlers(ui->window, (WindowHandlers){.load = window_load, .unload = window_unload});
  window_stack_push(ui->window, true);
}
