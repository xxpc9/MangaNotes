# Vendored: comic-text-detector (ctd)

Detection-only copy of the comic-text-detector model code, used by `app/models/ctd.py`. GPL-3.0 (see `LICENSE` at the
project root). Model weights are not here: they are downloaded to `backend/models/` by the model downloader.

| File | Source | Commit | Changes |
|---|---|---|---|
| `inference.py` | [dmMaze/comic-text-detector](https://github.com/dmMaze/comic-text-detector) `inference.py` | `440b978563c71b758e31aaa315d100faba1efa2f` | Detection only: mask refinement, annotation tool, debug viewer, OpenCV/ONNX backend and `__main__` removed; takes RGB, returns `(blk_list, mask)`; relative imports |
| `utils/textblock.py` | comic-text-detector `utils/textblock.py` | same | Relative import |
| `utils/db_utils.py` | comic-text-detector `utils/db_utils.py` | same | Credit header only |
| `utils/imgproc_utils.py` | comic-text-detector `utils/imgproc_utils.py` | same | Credit header only |
| `basemodel.py` | [dmMaze/BallonsTranslator](https://github.com/dmMaze/BallonsTranslator) `ballontranslator/modules/textdetector/ctd/basemodel.py` | `eeaddaace660a4cfff4210c40c81e11fa9299f60` | Relative imports; checkpoint loaded weights-only first |
| `yolov5/yolo.py` | BallonsTranslator `ballontranslator/modules/textdetector/yolov5/yolo.py` | same | Credit header only |
| `yolov5/common.py` | BallonsTranslator `ballontranslator/modules/textdetector/yolov5/common.py` | same | Credit header only |
| `yolov5/yolov5_utils.py` | BallonsTranslator `ballontranslator/modules/textdetector/yolov5/yolov5_utils.py` | same | Credit header only |

Why two sources: BallonsTranslator's network files are cleaned copies (training-only imports
removed); the post-processing comes from the original repo, which groups text lines into the model's YOLO text
blocks (`group_output(blks, lines, ...)`). BallonsTranslator's own copy discards those blocks.

The YOLOv5 parts are by Ultralytics (GPL-3.0).
