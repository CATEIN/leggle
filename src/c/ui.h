#pragma once
#include <pebble.h>

// Home: find a set (dictation / number entry) or pick a recent one.
void ui_home_push(void);

// Number entry. Up/Down change the digit, Select moves on, long Select
// finishes, Back goes back a digit (or cancels on the first). The value has
// `digits` digits (leading zeros allowed, e.g. set "00001" is not a thing but
// steps are). Called only when confirmed.
typedef void (*NumberCallback)(const char *digits, void *ctx);
void ui_number_push(const char *title, const char *initial, int max_digits, NumberCallback cb, void *ctx);

// Set screen: looks the set up (set number, or dictated text), then lists
// Continue / booklets / Go to step.
void ui_set_push(const char *set, const char *dictated_text);

typedef enum {
  STEP_START_LOC,      // resume at a saved location
  STEP_START_BOOKLET,  // first step of booklet `value`
  STEP_START_NUMBER,   // step printed as number `value`
} StepStart;

// The instruction viewer.
void ui_step_push(const char *set, StepStart how, int32_t value);

// Shared drawing helpers (ui_common.c).
void ui_draw_card(GContext *ctx, GRect bounds, const char *title, const char *body, int progress_pct);
GRect ui_inset_for_round(GRect bounds, int pad);
