/* ttycapture: puts a pseudo-terminal, or a pipe, in front of a file
 * descriptor.  a thread copies what is written there to the real one and into
 * a log.  used by misc.ttyCapture, POSIX only */
#ifndef TTYCAPTURE_H
#define TTYCAPTURE_H

#include "ttylog.h"

typedef struct TtyCapture TtyCapture;

/* starts capturing fd, NULL with errno set on failure: EBUSY when fd is
 * captured already, ENOSYS where there is no capture */
TtyCapture* ttycapture_start(int fd);

/* waits until all written so far is logged, the caller frees each entry */
TtyEntry* ttycapture_read(TtyCapture*);

/* gives fd back and frees the capture, what was not read is lost */
void ttycapture_stop(TtyCapture*);

/* the real descriptor behind fd when it is captured, else fd */
int ttycapture_real_fd(int fd);

#endif /* TTYCAPTURE_H */
