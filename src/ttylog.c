#include "ttylog.h"

#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <sys/ioctl.h>
#ifndef __wasi__
#include <termios.h>
#endif
#include <time.h>
#include <unistd.h>
#endif

#ifdef _MSC_VER
#define THREAD_LOCAL __declspec(thread)
#else
#define THREAD_LOCAL __thread
#endif

/* open logs of this thread */
static THREAD_LOCAL TtyLog* logs;

static double
ttylog_time(void) {
#ifdef _WIN32
  FILETIME ft;

  GetSystemTimeAsFileTime(&ft);
  /* 100 ns units since 1601 */
  return ((((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime) - 116444736000000000ull) / 10000.0;
#else
  struct timespec ts;

  clock_gettime(CLOCK_REALTIME, &ts);
  return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
#endif
}

void
ttylog_init(TtyLog* log, int fd) {
  log->next = NULL;
  log->fd = fd;
  log->head = NULL;
  log->tail = &log->head;
}

void
ttylog_open(TtyLog* log, int fd) {
  ttylog_init(log, fd);
  log->next = logs;
  logs = log;
}

void
ttylog_close(TtyLog* log) {
  TtyEntry *e, *next;
  TtyLog** p;

  for(p = &logs; *p; p = &(*p)->next)
    if(*p == log) {
      *p = log->next;
      break;
    }

  for(e = ttylog_take(log); e; e = next) {
    next = e->next;
    free(e);
  }
}

void
ttylog_add(TtyLog* log, const void* data, size_t len) {
  TtyEntry* e;

  if(!len || !(e = malloc(sizeof(TtyEntry) + len)))
    return;

  e->next = NULL;
  e->time = ttylog_time();
  e->cols = e->rows = 0;
  e->len = len;
  memcpy(e->data, data, len);

#ifdef TIOCGWINSZ
  {
    struct winsize ws;

    if(ioctl(log->fd, TIOCGWINSZ, &ws) == 0 && ws.ws_col) {
      e->cols = ws.ws_col;
      e->rows = ws.ws_row;
    }
  }
#endif

  *log->tail = e;
  log->tail = &e->next;
}

TtyEntry*
ttylog_take(TtyLog* log) {
  TtyEntry* head = log->head;

  log->head = NULL;
  log->tail = &log->head;
  return head;
}

int
ttylog_active(void) {
  return logs != NULL;
}

void
ttylog_tap(int fd, const void* data, size_t len) {
  TtyLog* log;

  for(log = logs; log; log = log->next)
    if(log->fd == fd)
      ttylog_add(log, data, len);
}
