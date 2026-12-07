# MKV playback handoff

The MKV work is on dev. In the previous short headless test, Marshals S1E1 displayed H.264 picture and scheduled nonzero AC-3 audio; sound was not independently heard. It reached about 23.6 displayed fps with zero reported presentation drops before seeking, and resumed after a seek to 120 seconds. Software decoding uses a libav worker and WebGL YUV rendering; range reads use a 2 MiB cache and prefetch.

Remaining work: investigate WebCodecs acceleration, sustained playback and audio/video synchronization; add FLAC and MPEG-4 Part 2 decoders and test 3 Ninjas and AVI; test HEVC, native MP4, and live TV. The AVI tested previously failed with `Codec not found`; FLAC was unsupported. The drop counter does not count frames never decoded. See the external notes for test evidence and screenshots; never commit credentials.
