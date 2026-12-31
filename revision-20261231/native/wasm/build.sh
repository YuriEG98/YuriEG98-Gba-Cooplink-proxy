#!/bin/sh
# Build public/vendor/cooplink/cooplink.{mjs,wasm}:
#   mGBA (GBA core only, M_CORE_GB=OFF) + ../linklab/online_sio.c
#   + cooplink_shim.c, via Emscripten, MODULARIZE + EXPORT_ES6 so the
#   factory can be instantiated twice in one process (two emulators).
#
# Emscripten lookup order: $EMSDK, ~/workspace/tools/emsdk, emcc in PATH.
# If none exists, install once (persistent, outside the repo):
#   git clone --depth 1 https://github.com/emscripten-core/emsdk.git ~/workspace/tools/emsdk
#   cd ~/workspace/tools/emsdk && TAR_OPTIONS=--no-same-owner ./emsdk install latest
#   ./emsdk activate latest
# (TAR_OPTIONS works around tar failing to chown in this VM.)
#
# Usage: ./build.sh [--clean]
set -eu
cd "$(dirname "$0")"
ROOT=$(cd ../.. && pwd)
BUILD=build-mgba-wasm
OUT="$ROOT/public/vendor/cooplink"

if [ "${1:-}" = "--clean" ]; then
	rm -rf "$BUILD"
fi

if [ -n "${EMSDK:-}" ] && [ -x "$EMSDK/upstream/emscripten/emcc" ]; then
	EMBIN="$EMSDK/upstream/emscripten"
elif [ -x "$HOME/workspace/tools/emsdk/upstream/emscripten/emcc" ]; then
	EMBIN="$HOME/workspace/tools/emsdk/upstream/emscripten"
elif command -v emcc >/dev/null 2>&1; then
	EMBIN=$(dirname "$(command -v emcc)")
else
	echo "emcc not found; install emsdk (see header of this script)" >&2
	exit 1
fi
export PATH="$EMBIN:$PATH"
echo "using $(emcc --version | head -1)"

# Minimal static libmgba, same feature set as native/linklab/Makefile
# (GBA only; GB/GBC intentionally out). HAVE_PTHREAD* are pre-seeded
# OFF: mGBA's CMake turns USE_PTHREADS on for every UNIX, which would
# compile with -pthread and force SharedArrayBuffer/COOP-COEP in the
# WebView. We want a plain single-threaded module.
if [ ! -f "$BUILD/libmgba.a" ]; then
	# _GNU_SOURCE: mGBA only adds it itself on Linux; without it
	# strdup/strlcpy/PATH_MAX are undeclared under Emscripten's libc.
	emcmake cmake -S ../mgba -B "$BUILD" \
		-DCMAKE_BUILD_TYPE=Release \
		-DCMAKE_C_FLAGS="-D_GNU_SOURCE -D_DEFAULT_SOURCE" \
		-DBUILD_STATIC=ON -DBUILD_SHARED=OFF \
		-DBUILD_QT=OFF -DBUILD_SDL=OFF -DBUILD_LIBRETRO=OFF \
		-DBUILD_TEST=OFF -DBUILD_SUITE=OFF -DBUILD_CINEMA=OFF \
		-DBUILD_HEADLESS=OFF -DBUILD_EXAMPLE=OFF -DBUILD_PYTHON=OFF \
		-DBUILD_PERF=OFF -DENABLE_SCRIPTING=OFF -DENABLE_DEBUGGERS=OFF \
		-DENABLE_GDB_STUB=OFF -DUSE_FFMPEG=OFF -DUSE_DISCORD_RPC=OFF \
		-DUSE_LUA=OFF -DUSE_SQLITE3=OFF -DUSE_LIBZIP=OFF -DUSE_MINIZIP=OFF \
		-DUSE_LZMA=OFF -DUSE_JSON_C=OFF -DUSE_FREETYPE=OFF -DUSE_ELF=OFF \
		-DUSE_EDITLINE=OFF -DUSE_PNG=OFF -DUSE_ZLIB=OFF \
		-DBUILD_GL=OFF -DBUILD_GLES2=OFF -DBUILD_GLES3=OFF -DUSE_EPOXY=OFF \
		-DM_CORE_GB=OFF -DM_CORE_GBA=ON \
		-DHAVE_PTHREAD=OFF -DHAVE_PTHREAD_CREATE=OFF -DHAVE_PTHREAD_H=OFF
	cmake --build "$BUILD" -j"$(nproc 2>/dev/null || echo 4)"
fi

mkdir -p "$OUT"

# Defines MUST match libmgba's (ENABLE_VFS/ENABLE_DIRECTORIES change
# the mCore layout; M_CORE_GBA as in the library build).
DEFINES="-DENABLE_VFS -DENABLE_DIRECTORIES -DM_CORE_GBA -D_GNU_SOURCE -D_DEFAULT_SOURCE"
INCLUDES="-I. -I../linklab -I../mgba/include -I$BUILD/include"

EXPORTS='["_cl_create","_cl_destroy","_cl_load_rom","_cl_load_save","_cl_save_size","_cl_copy_save","_cl_state_size","_cl_save_state","_cl_load_state","_cl_cheat_add","_cl_cheat_set_enabled","_cl_cheat_remove","_cl_cheat_clear","_cl_cheat_count","_cl_cheat_id_at","_cl_cheat_is_enabled","_cl_cheat_copy_code","_cl_cheat_copy_name","_cl_rtc_set_fake_epoch","_cl_rtc_set_wallclock","_cl_reset","_cl_run_frame","_cl_run_cycles","_cl_frame_counter","_cl_set_keys","_cl_video_buffer","_cl_video_width","_cl_video_height","_cl_video_stride","_cl_audio_read","_cl_audio_sample_rate","_cl_sio_receive","_cl_sio_set_link_up","_cl_sio_set_player_count","_cl_sio_set_active_mask","_cl_sio_poll_out","_cl_sio_announce_mode","_cl_sio_mode","_cl_sio_peer_mode","_cl_sio_link_up","_cl_sio_pending","_cl_sio_idle","_cl_save_state_if_idle","_cl_sio_outgoing_count","_cl_sio_overflow","_cl_sio_clear_overflow","_cl_sio_transfers_started","_cl_sio_transfers_finished","_cl_sio_packets_sent","_cl_sio_packets_received","_malloc","_free"]'

# shellcheck disable=SC2086
emcc -O3 -Wall -Wextra $DEFINES $INCLUDES \
	cooplink_shim.c ../linklab/online_sio.c "$BUILD/libmgba.a" \
	-o "$OUT/cooplink.mjs" \
	-sMODULARIZE=1 \
	-sEXPORT_ES6=1 \
	-sEXPORT_NAME=createCoopLinkModule \
	-sENVIRONMENT=web,worker,node \
	-sALLOW_MEMORY_GROWTH=1 \
	-sINITIAL_MEMORY=67108864 \
	-sMAXIMUM_MEMORY=536870912 \
	-sSTACK_SIZE=1048576 \
	-sEXPORTED_FUNCTIONS="$EXPORTS" \
	-sEXPORTED_RUNTIME_METHODS='["ccall","cwrap","HEAPU8","HEAPU16","HEAPU32","HEAP16"]' \
	-sASSERTIONS=0

ls -lh "$OUT/cooplink.mjs" "$OUT/cooplink.wasm"
