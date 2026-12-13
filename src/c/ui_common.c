#include "ui.h"

GRect ui_inset_for_round(GRect bounds, int pad) {
#ifdef PBL_ROUND
  // Largest centred rectangle that is comfortable on a round screen.
  int inset = bounds.size.w / 7;
  return grect_inset(bounds, GEdgeInsets(inset + pad / 2, inset - 4 + pad));
#else
  return grect_inset(bounds, GEdgeInsets(pad));
#endif
}

// A centred message card: bold title, smaller body, optional progress bar
// (progress_pct < 0 hides it).
void ui_draw_card(GContext *ctx, GRect bounds, const char *title, const char *body, int progress_pct) {
  GRect area = ui_inset_for_round(bounds, 6);
  GFont tf = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
  GFont bf = fonts_get_system_font(FONT_KEY_GOTHIC_18);
  int w = area.size.w;
  GSize ts = graphics_text_layout_get_content_size(title ? title : "", tf, GRect(0, 0, w, 60),
                                                   GTextOverflowModeWordWrap, GTextAlignmentCenter);
  GSize bs = graphics_text_layout_get_content_size(body ? body : "", bf, GRect(0, 0, w, 80),
                                                   GTextOverflowModeWordWrap, GTextAlignmentCenter);
  int bar = progress_pct >= 0 ? 12 : 0;
  int h = ts.h + bs.h + bar + 8;
  int y = area.origin.y + (area.size.h - h) / 2;
  graphics_context_set_text_color(ctx, GColorBlack);
  if (title) {
    graphics_draw_text(ctx, title, tf, GRect(area.origin.x, y, w, ts.h + 4), GTextOverflowModeWordWrap,
                       GTextAlignmentCenter, NULL);
  }
  y += ts.h + 4;
  if (body) {
    graphics_draw_text(ctx, body, bf, GRect(area.origin.x, y, w, bs.h + 4), GTextOverflowModeWordWrap,
                       GTextAlignmentCenter, NULL);
  }
  y += bs.h + 6;
  if (progress_pct >= 0) {
    GRect r = GRect(area.origin.x + w / 6, y, w * 2 / 3, 6);
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_draw_rect(ctx, r);
    graphics_context_set_fill_color(ctx, GColorBlack);
    int fill = (r.size.w - 2) * (progress_pct > 100 ? 100 : progress_pct) / 100;
    graphics_fill_rect(ctx, GRect(r.origin.x + 1, r.origin.y + 1, fill, r.size.h - 2), 0, GCornerNone);
  }
}
