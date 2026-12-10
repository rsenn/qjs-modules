/* mingw-ssize.h: make SSIZE_T and ssize_t the same type for 32-bit MinGW.
 * rule: force-included before the WAMR windows platform_internal.h, whose
 *   typedef SSIZE_T ssize_t
 * is then a redundant typedef instead of long vs int. */
#include <sys/types.h>
#include <windows.h>
#define SSIZE_T ssize_t
