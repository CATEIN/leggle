// The instruction viewer.
//
//   Up / Down        previous / next step (instant when cached or prefetched)
//   Select           zoom in (phone renders the step at twice the size)
//     in zoom: Up / Down pan vertically, Select pans across, Back zooms out
//   Hold Select      go to a step number
//   Back             back to the set screen
//
// After each step is shown the next one (then the previous one) is
// prefetched into the watch cache, so normal reading never waits on the phone.
#include "ui.h"
#include "comm.h"
#include "cache.h"
#include "recents.h"
#include "protocol.h"

#define LABEL_MS 1600
#define TOAST_MS 2200
#define STALL_MS 30000   // no word from the phone this long: ask again
#define STALL_TRIES 3

static Window *s_window;
static Layer *s_layer;
static char s_set[10];
static StepStart s_how;
static int32_t s_value;

static StepImage *s_cur;              // shown image (owned by the cache, pinned)
static int32_t s_cur_loc = LOC_NONE;

static bool s_waiting;                // a step to show is on its way
static int32_t s_wait_from;
static int s_wait_dir;
static char s_status[48];
static int s_progress = -1;

static bool s_prefetching;
static int32_t s_pf_from;
static int s_pf_dir;
static int32_t s_no_next = LOC_NONE;  // known ends of the set
static int32_t s_no_prev = LOC_NONE;
static int32_t s_pf_failed_from = LOC_NONE;  // prefetch that failed: not retried
static int s_pf_failed_dir;

static AppTimer *s_stall_timer;      // watchdog while waiting for a step
static int s_stall_tries;

static bool s_blocking_error;         // nothing to show and loading failed
static char s_error[64];

static char s_toast[48];
static AppTimer *s_toast_timer;
static bool s_show_label;
static AppTimer *s_label_timer;

static StepImage *s_zoom;
static bool s_zoom_waiting;
static GPoint s_zoom_off;
static bool s_zoom_focus_set;          // centre the zoom on this point (0..1000 of the image)
static GPoint s_zoom_focus;

static void maybe_prefetch(void);
static void show(int32_t loc);
static void zoom_offset_set(int x, int y);
static void resend_wait(void);
static void on_error(int code, const char *text, uint8_t purpose, int dir);

// ------------------------------------------------------------------ helpers

static void redraw(void) {
  if (s_layer) {
    layer_mark_dirty(s_layer);
  }
}

static void label_timeout(void *ctx) {
  s_label_timer = NULL;
  s_show_label = false;
  redraw();
}

static void toast_timeout(void *ctx) {
  s_toast_timer = NULL;
  s_toast[0] = 0;
  redraw();
}

static void toast(const char *text) {
  strncpy(s_toast, text, sizeof(s_toast) - 1);
  if (s_toast_timer) {
    app_timer_reschedule(s_toast_timer, TOAST_MS);
  } else {
    s_toast_timer = app_timer_register(TOAST_MS, toast_timeout, NULL);
  }
  redraw();
}

static void show_label(void) {
  s_show_label = true;
  if (s_label_timer) {
    app_timer_reschedule(s_label_timer, LABEL_MS);
  } else {
    s_label_timer = app_timer_register(LABEL_MS, label_timeout, NULL);
  }
  redraw();
}

// ----------------------------------------------------------------- watchdog
//
// Any word from the phone (status, image data) restarts the clock. If it stays
// silent while we wait, the request or its reply was lost: ask again, as
// leaving and re-entering the viewer would.

static void stall_stop(void) {
  if (s_stall_timer) {
    app_timer_cancel(s_stall_timer);
    s_stall_timer = NULL;
  }
}

static void stall_fired(void *ctx) {
  s_stall_timer = NULL;
  if (s_zoom_waiting) {
    on_error(ERR_TIMEOUT, "Zoom timed out", PURPOSE_ZOOM, 0);
  }
  if (!s_waiting) {
    return;
  }
  if (++s_stall_tries > STALL_TRIES) {
    on_error(ERR_TIMEOUT, "Phone not responding", PURPOSE_SHOW, s_wait_dir);
    return;
  }
  APP_LOG(APP_LOG_LEVEL_WARNING, "no reply from phone, asking again (%d)", s_stall_tries);
  s_prefetching = false;  // whatever was on its way is not coming
  resend_wait();
}

static void stall_kick(void) {
  if (!s_waiting && !s_zoom_waiting) {
    stall_stop();
  } else if (s_stall_timer) {
    app_timer_reschedule(s_stall_timer, STALL_MS);
  } else {
    s_stall_timer = app_timer_register(STALL_MS, stall_fired, NULL);
  }
}

static void request_show(int32_t from, int dir) {
  s_stall_tries = 0;
  s_waiting = true;
  s_blocking_error = false;
  s_wait_from = from;
  s_wait_dir = dir;
  s_progress = -1;
  snprintf(s_status, sizeof(s_status), "%s", comm_phone_ready() ? "Asking phone..." : "Waiting for phone...");
  stall_kick();
  redraw();
}

static void start(void) {
  s_prefetching = false;  // the phone drops prefetches for a user request
  switch (s_how) {
    case STEP_START_LOC:
      if (cache_get(s_value)) {
        show(s_value);
        break;
      }
      request_show(LOC_NONE, 0);
      comm_nav(s_set, s_value, 0, 0, PURPOSE_SHOW);
      break;
    case STEP_START_BOOKLET:
      request_show(LOC_NONE, 0);
      comm_nav(s_set, LOC_NONE, 0, s_value, PURPOSE_SHOW);
      break;
    case STEP_START_NUMBER:
      request_show(LOC_NONE, 0);
      comm_goto(s_set, s_value);
      break;
  }
}

static void show(int32_t loc) {
  StepImage *img = cache_get(loc);
  if (!img) {
    return;
  }
  s_cur = img;
  s_cur_loc = loc;
  cache_pin(loc);
  s_waiting = false;
  stall_kick();
  s_blocking_error = false;
  s_progress = -1;
  show_label();
  recents_set_progress(s_set, loc, img->label);
  redraw();
  maybe_prefetch();
}

static bool known(int32_t from, int dir) {
  int32_t to = cache_link(from, dir);
  return to != LOC_NONE && cache_get(to);
}

static void prefetch(int32_t from, int dir) {
  if (from == s_pf_failed_from && dir == s_pf_failed_dir) {
    return;  // failed before (e.g. no memory): only fetch it when asked to
  }
  s_prefetching = true;
  s_pf_from = from;
  s_pf_dir = dir;
  comm_nav(s_set, from, dir, 0, PURPOSE_PREFETCH);
}

static void maybe_prefetch(void) {
  if (s_prefetching || s_waiting || s_cur_loc == LOC_NONE) {
    return;
  }
  if (s_no_next != s_cur_loc && !known(s_cur_loc, 1)) {
    prefetch(s_cur_loc, 1);
    return;
  }
  if (s_no_prev != s_cur_loc && !known(s_cur_loc, -1)) {
    prefetch(s_cur_loc, -1);
    return;
  }
  // Two ahead when memory allows (cheap on black & white watches).
  int32_t next = cache_link(s_cur_loc, 1);
  if (next != LOC_NONE && s_no_next != next && !known(next, 1) && heap_bytes_free() > 30000) {
    prefetch(next, 1);
  }
}

static void navigate(int dir) {
  if (s_waiting) {
    return;  // one request at a time
  }
  if (s_cur_loc == LOC_NONE) {
    start();
    return;
  }
  if ((dir > 0 && s_no_next == s_cur_loc) || (dir < 0 && s_no_prev == s_cur_loc)) {
    toast(dir > 0 ? "That was the last step" : "This is the first step");
    return;
  }
  int32_t to = cache_link(s_cur_loc, dir);
  if (to != LOC_NONE && cache_get(to)) {
    show(to);
    return;
  }
  request_show(s_cur_loc, dir);
  if (s_prefetching && s_pf_from == s_cur_loc && s_pf_dir == dir) {
    return;  // already on its way: wait for the prefetch
  }
  s_prefetching = false;  // the phone drops prefetches for a user request
  comm_nav(s_set, s_cur_loc, dir, 0, PURPOSE_SHOW);
}

// Asks again for the step we are waiting for.
static void resend_wait(void) {
  if (!s_waiting) {
    return;
  }
  stall_kick();
  if (s_wait_from == LOC_NONE) {  // first step, a booklet start or a go-to
    int tries = s_stall_tries;
    start();
    s_stall_tries = tries;  // start() resets the count
  } else {
    comm_nav(s_set, s_wait_from, s_wait_dir, 0, PURPOSE_SHOW);
  }
}

static void zoom_exit(void) {
  if (s_zoom) {
    step_image_destroy(s_zoom);
    s_zoom = NULL;
  }
  s_zoom_waiting = false;
  redraw();
  maybe_prefetch();  // the zoom may have pushed prefetched steps out
}

// ------------------------------------------------------------- comm events

static void on_image(StepImage *img) {
  if (img->purpose == PURPOSE_ZOOM) {
    if (s_zoom_waiting && img->loc == s_cur_loc) {
      s_zoom_waiting = false;
      stall_kick();
      s_zoom = img;
      s_zoom_off = GPoint(0, 0);
      if (s_zoom_focus_set) {
        GRect b = layer_get_bounds(s_layer);
        GSize z = gbitmap_get_bounds(img->bitmap).size;
        zoom_offset_set(s_zoom_focus.x * z.w / 1000 - b.size.w / 2,
                        s_zoom_focus.y * z.h / 1000 - b.size.h / 2);
        s_zoom_focus_set = false;
      }
      s_progress = -1;
      redraw();
    } else {
      step_image_destroy(img);
    }
    return;
  }
  int32_t loc = img->loc, from = img->from;
  int dir = img->dir;
  uint8_t purpose = img->purpose;
  cache_put(img);
  if (purpose == PURPOSE_PREFETCH && s_prefetching && from == s_pf_from && dir == s_pf_dir) {
    s_prefetching = false;
  }
  if (s_waiting && (s_wait_dir == 0 ? purpose == PURPOSE_SHOW : (from == s_wait_from && dir == s_wait_dir))) {
    show(loc);
  } else {
    maybe_prefetch();
  }
}

static void on_error(int code, const char *text, uint8_t purpose, int dir) {
  bool is_end = code == ERR_END || code == ERR_START;
  if (purpose == PURPOSE_PREFETCH && code == ERR_CANCELLED) {
    // The phone dropped it for a request of ours. Ask properly if we were
    // waiting on it, otherwise prefetch again later.
    bool waited_on_it = s_waiting && s_prefetching && s_wait_from == s_pf_from && s_wait_dir == s_pf_dir;
    s_prefetching = false;
    if (waited_on_it) {
      resend_wait();
    } else {
      maybe_prefetch();
    }
    return;
  }
  if (purpose == PURPOSE_PREFETCH) {
    if (is_end) {
      if (code == ERR_END) {
        s_no_next = s_pf_from;
      } else {
        s_no_prev = s_pf_from;
      }
    }
    bool waited_on_it = s_waiting && s_wait_from == s_pf_from && s_wait_dir == s_pf_dir;
    s_prefetching = false;
    if (!waited_on_it) {
      if (!is_end) {
        s_pf_failed_from = s_pf_from;
        s_pf_failed_dir = s_pf_dir;
      }
      maybe_prefetch();
      return;
    }
    // The user is waiting for this one: report like a normal request.
  }
  if (purpose == PURPOSE_ZOOM) {
    s_zoom_waiting = false;
    stall_kick();
    toast(text && text[0] ? text : "Zoom failed");
    return;
  }
  if (!s_waiting) {
    return;
  }
  s_waiting = false;
  stall_kick();
  if (is_end && s_cur) {
    if (code == ERR_END) {
      s_no_next = s_cur_loc;
    } else {
      s_no_prev = s_cur_loc;
    }
    toast(code == ERR_END ? "That was the last step" : "This is the first step");
    return;
  }
  if (s_cur) {
    toast(text && text[0] ? text : "Could not load step");
  } else {
    s_blocking_error = true;
    snprintf(s_error, sizeof(s_error), "%s", text && text[0] ? text : "Could not load step");
    vibes_short_pulse();
  }
  redraw();
}

static void on_status(const char *text, uint8_t purpose) {
  if (s_waiting || s_zoom_waiting) {
    stall_kick();
    strncpy(s_status, text, sizeof(s_status) - 1);
    redraw();
  }
}

static void on_progress(uint32_t got, uint32_t total, uint8_t purpose) {
  bool awaited = (purpose == PURPOSE_ZOOM && s_zoom_waiting) ||
                 (s_waiting && (purpose == PURPOSE_SHOW ||
                                (s_prefetching && s_wait_from == s_pf_from && s_wait_dir == s_pf_dir)));
  if (awaited) {
    stall_kick();
  }
  if (awaited && total) {
    s_progress = (int)(got * 100 / total);
    snprintf(s_status, sizeof(s_status), "Receiving...");
    redraw();
  }
}

static void on_ready(void) {
  // The phone (re)connected: resend whatever we were waiting for.
  s_prefetching = false;  // a restarted phone side forgot any prefetch
  resend_wait();
  if (s_zoom_waiting) {
    comm_nav(s_set, s_cur_loc, 0, 0, PURPOSE_ZOOM);
  }
  maybe_prefetch();
}

static const CommHandlers s_comm = {
  .ready = on_ready,
  .status = on_status,
  .progress = on_progress,
  .image = on_image,
  .error = on_error,
};

// ------------------------------------------------------------------ drawing

static void draw_chip(GContext *ctx, GRect b, const char *text, bool bottom) {
  GFont f = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  GSize s = graphics_text_layout_get_content_size(text, f, GRect(0, 0, b.size.w - 20, 24),
                                                  GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter);
  int w = s.w + 14, h = 22;
  int margin = PBL_IF_ROUND_ELSE(10, 2);
  GRect r = GRect((b.size.w - w) / 2, bottom ? b.size.h - h - margin : margin, w, h);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, r, 6, GCornersAll);
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, text, f, GRect(r.origin.x, r.origin.y - 2, r.size.w, h), GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
}

static void draw_bitmap(GContext *ctx, GBitmap *bmp, GRect r) {
  graphics_context_set_compositing_mode(ctx, GCompOpAssign);
  graphics_draw_bitmap_in_rect(ctx, bmp, r);
}

static void update(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  if (s_zoom) {
    GSize z = gbitmap_get_bounds(s_zoom->bitmap).size;
    // (Centred when smaller than the screen in a direction.)
    int zx = z.w < b.size.w ? (b.size.w - z.w) / 2 : -s_zoom_off.x;
    int zy = z.h < b.size.h ? (b.size.h - z.h) / 2 : -s_zoom_off.y;
    draw_bitmap(ctx, s_zoom->bitmap, GRect(zx, zy, z.w, z.h));
    // Scroll position marks.
    graphics_context_set_fill_color(ctx, GColorBlack);
    if (z.h > b.size.h) {
      int bar = b.size.h * b.size.h / z.h;
      int y = s_zoom_off.y * (b.size.h - bar) / (z.h - b.size.h);
      graphics_fill_rect(ctx, GRect(b.size.w - PBL_IF_ROUND_ELSE(14, 3), y, 3, bar), 0, GCornerNone);
    }
    if (z.w > b.size.w) {
      int bar = b.size.w * b.size.w / z.w;
      int x = s_zoom_off.x * (b.size.w - bar) / (z.w - b.size.w);
      graphics_fill_rect(ctx, GRect(x, b.size.h - PBL_IF_ROUND_ELSE(14, 3), bar, 3), 0, GCornerNone);
    }
  } else if (s_cur) {
    GSize s = gbitmap_get_bounds(s_cur->bitmap).size;
    draw_bitmap(ctx, s_cur->bitmap, GRect((b.size.w - s.w) / 2, (b.size.h - s.h) / 2, s.w, s.h));
  } else if (s_blocking_error) {
    ui_draw_card(ctx, b, "Couldn't load", s_error, -1);
    graphics_context_set_text_color(ctx, GColorBlack);
    GRect a = ui_inset_for_round(b, 2);
    graphics_draw_text(ctx, "Select: try again", fonts_get_system_font(FONT_KEY_GOTHIC_14),
                       GRect(a.origin.x, a.origin.y + a.size.h - 18, a.size.w, 18), GTextOverflowModeTrailingEllipsis,
                       GTextAlignmentCenter, NULL);
    return;
  } else {
    ui_draw_card(ctx, b, "Loading", s_status, s_progress);
    return;
  }

  if (s_waiting || s_zoom_waiting) {
    // Keep the current step visible while the next one loads.
    char text[56];
    if (s_progress >= 0) {
      snprintf(text, sizeof(text), "%d%%", s_progress);
    } else {
      snprintf(text, sizeof(text), "%s", s_status);
    }
    draw_chip(ctx, b, text, true);
  } else if (s_toast[0]) {
    draw_chip(ctx, b, s_toast, true);
  }
  if ((s_show_label || s_waiting) && s_cur && !s_zoom) {
    draw_chip(ctx, b, s_cur->label, false);
  }
}

// ------------------------------------------------------------------ buttons

// Scrolls the zoomed image to (x, y), kept inside the image.
static void zoom_offset_set(int x, int y) {
  if (!s_zoom || !s_layer) {
    return;
  }
  GRect b = layer_get_bounds(s_layer);
  GSize z = gbitmap_get_bounds(s_zoom->bitmap).size;
  int maxx = z.w > b.size.w ? z.w - b.size.w : 0;
  int maxy = z.h > b.size.h ? z.h - b.size.h : 0;
  s_zoom_off.x = x < 0 ? 0 : (x > maxx ? maxx : x);
  s_zoom_off.y = y < 0 ? 0 : (y > maxy ? maxy : y);
  redraw();
}

static void pan(int dx, int dy) {
  GRect b = layer_get_bounds(s_layer);
  GSize z = gbitmap_get_bounds(s_zoom->bitmap).size;
  int maxx = z.w > b.size.w ? z.w - b.size.w : 0;
  int x = s_zoom_off.x + dx;
  if (dx > 0 && s_zoom_off.x >= maxx) {
    x = 0;  // wrap back to the left edge
  }
  zoom_offset_set(x, s_zoom_off.y + dy);
}

static void up_click(ClickRecognizerRef r, void *ctx) {
  if (s_zoom) {
    pan(0, -layer_get_bounds(s_layer).size.h * 2 / 3);
    return;
  }
  navigate(-1);
}

static void down_click(ClickRecognizerRef r, void *ctx) {
  if (s_zoom) {
    pan(0, layer_get_bounds(s_layer).size.h * 2 / 3);
    return;
  }
  navigate(1);
}

static void zoom_request(void) {
  if (s_cur && !s_zoom_waiting && !s_waiting) {
    s_zoom_waiting = true;
    s_progress = -1;
    snprintf(s_status, sizeof(s_status), "Zooming...");
    s_prefetching = false;  // the phone drops prefetches for a user request
    stall_kick();
    comm_nav(s_set, s_cur_loc, 0, 0, PURPOSE_ZOOM);
    redraw();
  }
}

static void select_click(ClickRecognizerRef r, void *ctx) {
  if (s_blocking_error || (!s_cur && !s_waiting)) {
    start();
    return;
  }
  if (s_zoom) {
    pan(layer_get_bounds(s_layer).size.w * 2 / 3, 0);
    return;
  }
  zoom_request();
}

static void goto_entered(const char *digits, void *ctx) {
  zoom_exit();
  s_how = STEP_START_NUMBER;
  s_value = atoi(digits);
  start();
}

static void select_long(ClickRecognizerRef r, void *ctx) {
  char initial[8] = "1";
  if (s_cur && s_cur->step >= 0) {
    snprintf(initial, sizeof(initial), "%d", s_cur->step);
  }
  ui_number_push("Go to step", initial, 4, goto_entered, NULL);
}

static void back_click(ClickRecognizerRef r, void *ctx) {
  if (s_zoom || s_zoom_waiting) {
    zoom_exit();
    return;
  }
  window_stack_pop(true);
}

static void click_config(void *ctx) {
  window_single_click_subscribe(BUTTON_ID_UP, up_click);
  window_single_click_subscribe(BUTTON_ID_DOWN, down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, select_long, NULL);
  window_single_click_subscribe(BUTTON_ID_BACK, back_click);
}

// -------------------------------------------------------------------- touch
// Pebble Time 2 and Round 2 have touchscreens: double-tap zooms in on the
// tapped spot (and out again), dragging pans the zoomed step, swipes go to
// the next (left/up) or previous (right/down) step, a tap shows the label.

#if defined(_PBL_API_EXISTS_touch_service_subscribe)
#define TOUCH_SLOP 10          // px of movement before a touch is a drag
#define SWIPE_MIN 30           // px for a swipe
#define DOUBLE_TAP_MS 350
#define DOUBLE_TAP_DIST 40     // px between the two taps

static struct {
  bool down, dragging, ignore;
  GPoint start, last;
  uint64_t last_tap_ms;
  GPoint last_tap;
} s_touch;

static uint64_t now_ms(void) {
  time_t sec;
  uint16_t ms;
  time_ms(&sec, &ms);
  return (uint64_t)sec * 1000 + ms;
}

static void double_tap(GPoint p) {
  if (s_zoom || s_zoom_waiting) {
    zoom_exit();
    return;
  }
  if (!s_cur || !s_layer) {
    return;
  }
  // Remember where in the step the tap was, to centre the zoom there.
  GRect b = layer_get_bounds(s_layer);
  GSize sz = gbitmap_get_bounds(s_cur->bitmap).size;
  int ix = p.x - (b.size.w - sz.w) / 2, iy = p.y - (b.size.h - sz.h) / 2;
  ix = ix < 0 ? 0 : (ix > sz.w ? sz.w : ix);
  iy = iy < 0 ? 0 : (iy > sz.h ? sz.h : iy);
  s_zoom_focus = GPoint(sz.w ? ix * 1000 / sz.w : 500, sz.h ? iy * 1000 / sz.h : 500);
  s_zoom_focus_set = true;
  zoom_request();
}

static void touch_handler(const TouchEvent *e, void *ctx) {
  GPoint p = GPoint(e->x, e->y);
  switch (e->type) {
    case TouchEvent_Touchdown:
      s_touch.down = true;
      s_touch.dragging = false;
      s_touch.ignore = e->non_navigational;
      s_touch.start = s_touch.last = p;
      break;
    case TouchEvent_PositionUpdate:
      if (!s_touch.down || s_touch.ignore) {
        break;
      }
      if (!s_touch.dragging &&
          (abs(p.x - s_touch.start.x) > TOUCH_SLOP || abs(p.y - s_touch.start.y) > TOUCH_SLOP)) {
        s_touch.dragging = true;
      }
      if (s_touch.dragging && s_zoom) {
        // The image follows the finger.
        zoom_offset_set(s_zoom_off.x - (p.x - s_touch.last.x), s_zoom_off.y - (p.y - s_touch.last.y));
      }
      s_touch.last = p;
      break;
    case TouchEvent_Liftoff: {
      if (!s_touch.down || s_touch.ignore) {
        s_touch.down = false;
        break;
      }
      s_touch.down = false;
      if (s_touch.dragging) {
        s_touch.last_tap_ms = 0;
        if (s_zoom || s_zoom_waiting) {
          break;
        }
        int dx = s_touch.last.x - s_touch.start.x, dy = s_touch.last.y - s_touch.start.y;
        if (abs(dx) >= abs(dy) && abs(dx) >= SWIPE_MIN) {
          navigate(dx < 0 ? 1 : -1);
        } else if (abs(dy) > abs(dx) && abs(dy) >= SWIPE_MIN) {
          navigate(dy < 0 ? 1 : -1);
        }
        break;
      }
      uint64_t t = now_ms();
      if (s_touch.last_tap_ms && t - s_touch.last_tap_ms <= DOUBLE_TAP_MS &&
          abs(p.x - s_touch.last_tap.x) <= DOUBLE_TAP_DIST && abs(p.y - s_touch.last_tap.y) <= DOUBLE_TAP_DIST) {
        s_touch.last_tap_ms = 0;
        double_tap(s_touch.last_tap);
      } else {
        s_touch.last_tap_ms = t;
        s_touch.last_tap = p;
        if (s_cur && !s_zoom) {
          show_label();
        }
      }
      break;
    }
  }
}

static void touch_start(void) {
  memset(&s_touch, 0, sizeof(s_touch));
  touch_service_subscribe(touch_handler, NULL);
}

static void touch_stop(void) {
  touch_service_unsubscribe();
}
#else
static void touch_start(void) {}
static void touch_stop(void) {}
#endif

// ------------------------------------------------------------------- window

static void window_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_layer = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_layer, update);
  layer_add_child(root, s_layer);
}

static void window_appear(Window *w) {
  comm_set_handlers(&s_comm);
  touch_start();
}

static void window_disappear(Window *w) {
  touch_stop();
}

static void window_unload(Window *w) {
  comm_set_handlers(NULL);
  stall_stop();
  step_image_destroy(s_zoom);
  s_zoom = NULL;
  s_zoom_waiting = false;
  if (s_toast_timer) {
    app_timer_cancel(s_toast_timer);
    s_toast_timer = NULL;
  }
  if (s_label_timer) {
    app_timer_cancel(s_label_timer);
    s_label_timer = NULL;
  }
  cache_pin(LOC_NONE);
  layer_destroy(s_layer);
  s_layer = NULL;
  window_destroy(w);
  s_window = NULL;
}

void ui_step_push(const char *set, StepStart how, int32_t value) {
  strncpy(s_set, set, sizeof(s_set) - 1);
  s_how = how;
  s_value = value;
  s_cur = NULL;
  s_cur_loc = LOC_NONE;
  s_waiting = s_prefetching = s_blocking_error = s_zoom_waiting = false;
  s_no_next = s_no_prev = s_pf_failed_from = LOC_NONE;
  s_toast[0] = 0;
  s_status[0] = 0;
  s_progress = -1;
  s_window = window_create();
  window_set_click_config_provider(s_window, click_config);
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = window_load, .appear = window_appear, .disappear = window_disappear, .unload = window_unload});
#if defined(_PBL_API_EXISTS_window_set_touch_bridge_disabled)
  // Our own gestures replace the system's touch-to-button mapping here.
  window_set_touch_bridge_disabled(s_window, true);
#endif
  window_stack_push(s_window, true);
  comm_set_handlers(&s_comm);
  if (how == STEP_START_LOC && cache_get(value)) {
    show(value);
  } else {
    start();
  }
}
