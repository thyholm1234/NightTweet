#!/usr/bin/env python3
"""Build every ONNX model for the native engine, write models/manifest.json and validate.

    python tools/convert/build_models.py --out models/ [--only ID ...] [--skip-validate]

Sources (pinned by SHA-256 in tools/convert/sources.json):

* BirdNET V2.4 classifier – the web app's TF.js layers-model (src/assets/models/birdnet-v2.4), rebuilt in Keras
  with a Python twin of birdnet-layer.js (MelSpecLayerSimple: real-part STFT as a strided convolution, mel
  filterbank, magnitude scaling). The upstream FP32 .tflite does not convert (tf2onnx: RFFT2D followed by
  Squeeze is unsupported) and a convolution STFT runs on every execution provider. See docs/decisions.md.
  Outputs: `scores [N, 6522]` (probabilities, sigmoid included) and `embeddings [N, 1024]` (GLOBAL_AVG_POOL).
* Chirpity Nocmig 2024-12 and 2023-05 – the web app's TF.js graph-models. The GraphDef in model.json is rebuilt
  as a TensorFlow graph (mixed-precision casts removed: TF.js computes in float32 too; TF.js-only fused ops
  expanded), converted with tf2onnx, and the spectrogram front end of chirpitySpec() is merged in front, so the
  ONNX input is raw audio `audio [N, 72000]` at 24 kHz. Output `scores [N, classes]`.
* FrogNET 1.0.2 – Chirpity's BirdNET V2.4 with an added head for 24 European amphibians (TF.js layers-model in
  src/assets/models/frognet-v1.0.2), built like BirdNET. Outputs `scores [N, 6548]`, `embeddings [N, 1024]`.
* Nighthawk 0.3.1 – the upstream SavedModel (1 s at 22.05 kHz), batched with a convolution STFT front end; see
  nighthawk_function(). The web app's TF.js graph-model comes from the same function (--export-nighthawk-tfjs).
  Output `scores [N, 130]` (calibrated probabilities).
* BirdNET geomodel V2.4 – upstream MData FP16 .tflite via tf2onnx. Input `[N, 3]` (lat, lon, week), output
  `[N, 6522]`. Always run on CPU.

Each model gets *.fp32.onnx and *.fp16.onnx (float16 inside, float32 inputs/outputs). The geomodel is FP32 only.
"""
import argparse
import base64
import hashlib
import json
import pathlib
import shutil
import sys
import types

ROOT = pathlib.Path(__file__).resolve().parents[2]
HERE = pathlib.Path(__file__).resolve().parent
ASSETS = ROOT / "src" / "assets" / "models"
CACHE = HERE / "cache"
OPSET = 17

# tensorflowjs imports tensorflow_decision_forests unconditionally, and the TF-DF wheel for TF 2.19 needs a newer
# protobuf than TF 2.19 allows. Nothing here uses it, so an empty module stands in.
sys.modules.setdefault("tensorflow_decision_forests", types.ModuleType("tensorflow_decision_forests"))

import numpy as np  # noqa: E402
import onnx  # noqa: E402
from onnx import TensorProto, helper, numpy_helper  # noqa: E402

LICENCE = "CC BY-NC-SA 4.0"


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def check_sources():
    src = json.loads((HERE / "sources.json").read_text(encoding="utf-8"))
    for s in src["files"]:
        p = ROOT / s["path"]
        if not p.exists():
            if "url" not in s:
                sys.exit(f"missing source {s['path']}")
            import urllib.request
            p.parent.mkdir(parents=True, exist_ok=True)
            print("download", s["url"])
            urllib.request.urlretrieve(s["url"], p)
        got = sha256(p)
        if got != s["sha256"]:
            sys.exit(f"checksum mismatch for {s['path']}: {got}")


# ---------------------------------------------------------------- BirdNET (Keras rebuild)

def exact_batchnorm(model, keras):
    """A BatchNormalization on a 2-D tensor (FrogNET's 1024-wide head) is not fused: Keras computes
    gamma·rsqrt(var+ε), and TF's constant folding evaluates that with Eigen's fast-math Rsqrt, an approximation that
    depends on the CPU (AVX2 vs AVX-512). The folded constant then differed by up to 2 ULP between CI runners and
    the ONNX file was not reproducible. Such layers get their scale and offset computed exactly here (float64,
    rounded once to float32) and apply them as x·scale + offset; 4-D BatchNorms (fused, folded by tf2onnx in numpy)
    are left alone, so BirdNET's file does not change."""
    import tensorflow as tf

    def walk(layers):   # FrogNET's head is a nested Sequential
        for layer in layers:
            yield layer
            if hasattr(layer, "layers"):
                yield from walk(layer.layers)
    for layer in walk(model.layers):
        if not isinstance(layer, keras.layers.BatchNormalization) or len(layer.input_shape) != 2:
            continue
        g, b, mean, var = (w.astype(np.float64) for w in layer.get_weights())
        scale = g / np.sqrt(var + np.float64(np.float32(layer.epsilon)))
        sc, off = scale.astype(np.float32), (b - mean * scale).astype(np.float32)
        # the constants are made inside the call, so they belong to the traced graph
        layer.call = lambda x, training=None, sc=sc, off=off: x * tf.constant(sc) + tf.constant(off)


def birdnet_keras(folder="birdnet-v2.4"):
    import tensorflow as tf
    import tf_keras as keras
    from tensorflowjs.converters import keras_tfjs_loader

    class MelSpecLayerSimple(keras.layers.Layer):
        """Python twin of src/assets/js/birdnet-layer.js (convolution path)."""

        def __init__(self, sample_rate, spec_shape, frame_step, frame_length, fmin, fmax, mel_filterbank,
                     data_format="channels_last", **kw):
            super().__init__(**kw)
            sampleRate, specShape, frameStep, frameLength, melFilterbank = (
                sample_rate, spec_shape, frame_step, frame_length, mel_filterbank)
            self.data_format = data_format
            self.sampleRate, self.specShape, self.frameStep = sampleRate, specShape, frameStep
            self.frameLength, self.fmin, self.fmax = frameLength, fmin, fmax
            self.mels = melFilterbank
            fb = np.asarray(melFilterbank, dtype=np.float32)            # [frameLength/2+1, melBins]
            used = np.nonzero(np.any(fb != 0, axis=1))[0]
            lo, hi = (int(used[0]), int(used[-1])) if len(used) else (0, fb.shape[0] - 1)
            n = np.arange(frameLength, dtype=np.float64)[:, None]
            k = np.arange(lo, hi + 1, dtype=np.float64)[None, :]
            w = 0.5 - 0.5 * np.cos(2 * np.pi * n / frameLength)
            # float64 maths cast to float32, like the Float32Array in JS
            self.kernel = (w * np.cos(2 * np.pi * n * k / frameLength)).astype(np.float32)[:, None, :]
            self.mel_fb = fb[lo:hi + 1]

        def build(self, input_shape):
            self.mag_scale = self.add_weight(name="magnitude_scaling", shape=(), initializer=keras.initializers.Constant(1.23))
            super().build(input_shape)

        def call(self, x):
            mx = tf.reduce_max(x, axis=-1, keepdims=True)
            mn = tf.reduce_min(x, axis=-1, keepdims=True)
            x = tf.math.divide_no_nan(x - mn, mx - mn) * 2.0 - 1.0
            spec = tf.nn.conv1d(x[..., None], tf.constant(self.kernel), stride=self.frameStep, padding="VALID")
            frames, bins = tf.shape(spec)[1], self.kernel.shape[2]
            p = tf.reshape(tf.square(spec), [-1, bins])
            e = 1.0 / (1.0 + tf.exp(self.mag_scale))
            mel = tf.pow(tf.matmul(p, tf.constant(self.mel_fb)), e)
            mel = tf.reshape(mel, [-1, frames, self.mel_fb.shape[1]])
            return tf.transpose(tf.reverse(mel, axis=[-1]), [0, 2, 1])[..., None]

        def compute_output_shape(self, s):
            return (s[0], self.specShape[0], self.specShape[1], 1)

        def get_config(self):
            c = super().get_config()
            c.update(sample_rate=self.sampleRate, spec_shape=self.specShape, frame_step=self.frameStep,
                     frame_length=self.frameLength, fmin=self.fmin, fmax=self.fmax, mel_filterbank=self.mels,
                     data_format=self.data_format)
            return c

    keras.utils.get_custom_objects()["MelSpecLayerSimple"] = MelSpecLayerSimple
    m = keras_tfjs_loader.load_keras_model(str(ASSETS / folder / "model.json"))
    exact_batchnorm(m, keras)
    return keras.Model(m.inputs, [m.outputs[0], m.get_layer("GLOBAL_AVG_POOL").output])


def build_birdnet(out, folder="birdnet-v2.4", mid="birdnet-v2.4"):
    import tensorflow as tf
    import tf2onnx
    model = birdnet_keras(folder)
    spec = (tf.TensorSpec([None, 144000], tf.float32, name="audio"),)

    @tf.function(input_signature=spec)
    def f(audio):
        y, e = model(audio, training=False)
        return {"scores": tf.identity(y, name="scores"), "embeddings": tf.identity(e, name="embeddings")}

    m, _ = tf2onnx.convert.from_function(f, input_signature=spec, opset=OPSET)
    return finish(m, out, mid)


# ---------------------------------------------------------------- Nighthawk (SavedModel → batched function)

NIGHTHAWK = CACHE / "nighthawk-0.3.1"


def nighthawk_function():
    """Nighthawk's SavedModel takes one unbatched 1 s window (22050 samples at 22.05 kHz) and computes its spectrogram
    with tf.signal.stft (RFFT + ComplexAbs, which tf2onnx cannot convert). This rebuilds the same front end with
    batches: the Hann-windowed DFT as a 512-tap strided convolution, |X|, the same mel matrix (128 bands,
    100–11025 Hz), flipped, and the bilinear resize from 169 to 171 frames as a fixed matrix. The network is the
    SavedModel's own; its species head (logits) goes through a sigmoid and Nighthawk's per-taxon sigmoid
    calibration (test_config/probability_calibrations.csv, as its detector does by default).
    Output `scores [N, 130]`: calibrated probabilities."""
    import csv
    import tensorflow as tf
    o = tf.saved_model.load(str(NIGHTHAWK / "saved_model_with_preprocessing"))
    sr, n_in, fl, hop = 22050, 22050, 512, 128
    frames = (n_in - fl) // hop + 1
    n = np.arange(fl, dtype=np.float64)[:, None]
    k = np.arange(fl // 2 + 1, dtype=np.float64)[None, :]
    hann = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(fl) / fl))[:, None]
    kern = np.concatenate([hann * np.cos(2 * np.pi * n * k / fl), hann * -np.sin(2 * np.pi * n * k / fl)],
                          axis=1).astype(np.float32)[:, None, :]
    mel = tf.signal.linear_to_mel_weight_matrix(128, fl // 2 + 1, sr, 100.0, 11025.0).numpy()
    eye = np.eye(frames, dtype=np.float32)[None, :, :, None]
    resize = tf.image.resize(eye, [frames, 171], method="bilinear").numpy()[0, :, :, 0]
    species = (NIGHTHAWK / "species.txt").read_text(encoding="utf-8").split()
    with open(NIGHTHAWK / "probability_calibrations.csv", encoding="utf-8") as fh:
        cal = {r["Taxon"]: (float(r["A"]), float(r["B"])) for r in csv.DictReader(fh)}
    missing = [x for x in species if x not in cal]
    if missing:
        sys.exit(f"Nighthawk: no calibration for {missing}")
    a = np.array([cal[x][0] for x in species], np.float32)
    b = np.array([cal[x][1] for x in species], np.float32)
    half = fl // 2 + 1

    def f(audio):
        z = tf.nn.conv1d(audio[..., None], tf.constant(kern), stride=hop, padding="VALID")
        re, im = z[..., :half], z[..., half:]
        # tensordot (reshape + MatMul) instead of einsum: TF.js and tf2onnx both handle it
        m = tf.transpose(tf.tensordot(tf.sqrt(re * re + im * im), tf.constant(mel), axes=1), [0, 2, 1])
        spec = tf.tensordot(tf.reverse(m, axis=[1]), tf.constant(resize), axes=1)
        p = tf.sigmoid(o.model(spec[..., None], False, None)[3])
        return tf.sigmoid(-(tf.constant(a) * p + tf.constant(b)))
    return f, o


def build_nighthawk(out):
    import tensorflow as tf
    import tf2onnx
    fn, _keep = nighthawk_function()
    spec = (tf.TensorSpec([None, 22050], tf.float32, name="audio"),)

    @tf.function(input_signature=spec)
    def f(audio):
        return {"scores": tf.identity(fn(audio), name="scores")}

    # the restored SavedModel's variables are captured resources, which from_function would turn into extra
    # graph inputs: freeze them into constants first
    from tensorflow.python.framework.convert_to_constants import convert_variables_to_constants_v2
    frozen = convert_variables_to_constants_v2(f.get_concrete_function())
    gd = frozen.graph.as_graph_def()
    ins = [t.name for t in frozen.inputs]
    outs = [t.name for t in frozen.outputs]
    m, _ = tf2onnx.convert.from_graph_def(gd, input_names=ins, output_names=outs, opset=OPSET)
    rename = {ins[0]: "audio", outs[0]: "scores"}
    for v in list(m.graph.input) + list(m.graph.output):
        v.name = rename.get(v.name, v.name)
    for node in m.graph.node:
        node.input[:] = [rename.get(x, x) for x in node.input]
        node.output[:] = [rename.get(x, x) for x in node.output]
    # FP32 only: in float16 the calibrated scores drift past the 2e-2 tolerance (2.6e-2 on bird07), and the
    # engine runs FP32 on GPUs by default anyway
    return finish(m, out, "nighthawk-v0.3.1", fp16=False)


def export_nighthawk_tfjs():
    """Writes the web app's TF.js graph-model of Nighthawk (src/assets/models/nighthawk-v0.3.1) from the same
    batched function, plus its labels (Scientific_Common from Nighthawk's eBird taxonomy). Run by hand:
    python tools/convert/build_models.py --export-nighthawk-tfjs"""
    import csv
    import tempfile
    import tensorflow as tf
    from tensorflowjs.converters import tf_saved_model_conversion_v2 as conv
    fn, o = nighthawk_function()
    mod = tf.Module()
    mod.o = o
    mod.f = tf.function(lambda audio: {"scores": fn(audio)},
                        input_signature=[tf.TensorSpec([None, 22050], tf.float32, name="audio")])
    dest = ASSETS / "nighthawk-v0.3.1"
    with tempfile.TemporaryDirectory() as tmp:
        tf.saved_model.save(mod, tmp, signatures={"serving_default": mod.f})
        for x in dest.glob("group1-shard*"):
            x.unlink()
        conv.convert_tf_saved_model(tmp, str(dest), signature_def="serving_default", saved_model_tags="serve",
                                    weight_shard_size_bytes=4 * 1024 * 1024)
    with open(NIGHTHAWK / "ebird_taxonomy.csv", encoding="utf-8") as fh:
        tax = {r["code"]: (r["sci_name"], r["name"]) for r in csv.DictReader(fh)}
    species = (NIGHTHAWK / "species.txt").read_text(encoding="utf-8").split()
    (dest / "labels.txt").write_text("".join(f"{tax[c][0]}_{tax[c][1]}\n" for c in species), encoding="utf-8")
    print("wrote", dest)


# ---------------------------------------------------------------- Chirpity (TF.js graph → TF graph → ONNX)

FUSED_BASE = {"_FusedConv2D": "Conv2D", "FusedDepthwiseConv2dNative": "DepthwiseConv2dNative",
              "_FusedDepthwiseConv2dNative": "DepthwiseConv2dNative", "_FusedMatMul": "MatMul"}
BASE_ATTRS = {"Conv2D": ["T", "strides", "padding", "data_format", "dilations", "explicit_paddings", "use_cudnn_on_gpu"],
              "DepthwiseConv2dNative": ["T", "strides", "padding", "data_format", "dilations", "explicit_paddings"],
              "MatMul": ["T", "transpose_a", "transpose_b"]}


def tfjs_graph_def(model_dir):
    """model.json + weight shards → a plain float32 tf.GraphDef."""
    import tensorflow as tf
    from google.protobuf import json_format

    mj = json.loads((model_dir / "model.json").read_text(encoding="utf-8"))
    weights = {}
    for group in mj["weightsManifest"]:
        buf = b"".join((model_dir / p).read_bytes() for p in group["paths"])
        off = 0
        for w in group["weights"]:
            if "quantization" in w:
                raise SystemExit("quantized TF.js weights are not supported")
            dt = {"float32": np.float32, "int32": np.int32}[w["dtype"]]
            n = int(np.prod(w["shape"])) if w["shape"] else 1
            weights[w["name"]] = np.frombuffer(buf, dtype=dt, count=n, offset=off).reshape(w["shape"])
            off += n * 4

    def fix_types(attr):
        for k in ("T", "DstT", "SrcT", "dtype"):
            if k in attr and attr[k].get("type") == "DT_HALF":
                attr[k] = {"type": "DT_FLOAT"}

    gd = tf.compat.v1.GraphDef()
    for n in mj["modelTopology"]["node"]:
        # empty list attributes (explicit_paddings) are TF's default anyway and internal "_..." hints (_input_shapes)
        # are optional; tf2onnx cannot type either
        attr = {k: v for k, v in n.get("attr", {}).items() if v != {"list": {}} and not k.startswith("_")}
        fix_types(attr)
        op, name, inputs = n["op"], n["name"], list(n.get("input", []))
        if op == "Const" and name in weights:
            node = gd.node.add(name=name, op="Const")
            v = weights[name]
            node.attr["dtype"].type = tf.as_dtype(v.dtype).as_datatype_enum
            node.attr["value"].tensor.CopyFrom(tf.make_tensor_proto(v))
            continue
        if op == "Cast" and attr.get("SrcT") == attr.get("DstT"):
            op, attr = "Identity", {"T": attr["SrcT"]}
        if op in FUSED_BASE:
            base = FUSED_BASE[op]
            fused = [base64.b64decode(s).decode() for s in attr.get("fused_ops", {}).get("list", {}).get("s", [])]
            args = inputs[2:]
            cur = f"{name}/base" if fused else name
            node = json_format.ParseDict({"name": cur, "op": base, "input": inputs[:2],
                                          "attr": {k: v for k, v in attr.items() if k in BASE_ATTRS[base]}},
                                         tf.compat.v1.NodeDef())
            gd.node.append(node)
            for i, f in enumerate(fused):
                nm = name if i == len(fused) - 1 else f"{name}/{f}"
                if f == "BiasAdd":
                    a = {"T": {"type": "DT_FLOAT"}}
                    if "data_format" in attr:
                        a["data_format"] = attr["data_format"]
                    nd = {"name": nm, "op": "BiasAdd", "input": [cur, args.pop(0)], "attr": a}
                elif f in ("Relu", "Relu6", "Elu", "Sigmoid", "Tanh"):
                    nd = {"name": nm, "op": f, "input": [cur], "attr": {"T": {"type": "DT_FLOAT"}}}
                elif f == "LeakyRelu":
                    nd = {"name": nm, "op": f, "input": [cur],
                          "attr": {"T": {"type": "DT_FLOAT"}, "alpha": attr.get("leakyrelu_alpha", {"f": 0.2})}}
                else:
                    raise SystemExit(f"unsupported fused op {f} in {name}")
                gd.node.append(json_format.ParseDict(nd, tf.compat.v1.NodeDef()))
                cur = nm
            continue
        gd.node.append(json_format.ParseDict({"name": name, "op": op, "input": inputs, "attr": attr},
                                             tf.compat.v1.NodeDef()))
    sig = mj["signature"]
    inp = next(iter(sig["inputs"].values()))
    outp = next(iter(sig["outputs"].values()))
    dims = [int(d["size"]) for d in inp["tensorShape"]["dim"]]
    return gd, inp["name"], outp["name"], dims


def chirpity_frontend(H, W, N=72000, n_fft=512, hop=186):
    """ONNX subgraph doing what chirpitySpec() in chirpity-spec.js does: audio [N, 72000] → image [N, H, W, 1]."""
    bins = n_fft // 2
    n = np.arange(n_fft, dtype=np.float64)[:, None]
    b = np.arange(bins, dtype=np.float64)[None, :]
    w = 0.5 - 0.5 * np.cos(2 * np.pi * n / n_fft)
    a = 2 * np.pi * n * b / n_fft
    # chirpityKernels(): float64 maths stored in a Float32Array, layout [n, 1, 2*bins] → ONNX Conv weight [2*bins, 1, n]
    k = np.concatenate([(w * np.cos(a)).astype(np.float32), (-w * np.sin(a)).astype(np.float32)], axis=1)
    kernel = np.ascontiguousarray(k.T[:, None, :])
    frames = (N - n_fft) // hop + 1
    assert frames >= W and bins >= H
    c = lambda name, v, dt=np.int64: numpy_helper.from_array(np.asarray(v, dtype=dt), name)  # noqa: E731
    inits = [
        numpy_helper.from_array(kernel, "pre/kernel"),
        c("pre/ax1", [1]), c("pre/ax_last", [-1]),
        c("pre/split", [bins, bins]),
        c("pre/s_start", [0, 0]), c("pre/s_end", [H, W]), c("pre/s_axes", [1, 2]),
        c("pre/f_start", [-1]), c("pre/f_end", [-(2 ** 62)]), c("pre/f_axes", [1]), c("pre/f_step", [-1]),
        c("pre/rowscale", np.concatenate([np.ones(H - 10), np.full(10, 1 / 5)]).reshape(1, H, 1), np.float32),
        c("pre/c255", 255.0, np.float32), c("pre/zero", 0.0, np.float32),
    ]
    nodes = [
        helper.make_node("Unsqueeze", ["audio", "pre/ax1"], ["pre/x3"]),                            # [N, 1, 72000]
        helper.make_node("Conv", ["pre/x3", "pre/kernel"], ["pre/z"], strides=[hop], pads=[0, 0]),  # [N, 512, 385]
        helper.make_node("Split", ["pre/z", "pre/split"], ["pre/re", "pre/im"], axis=1),
        helper.make_node("Mul", ["pre/re", "pre/re"], ["pre/re2"]),
        helper.make_node("Mul", ["pre/im", "pre/im"], ["pre/im2"]),
        helper.make_node("Add", ["pre/re2", "pre/im2"], ["pre/p"]),
        helper.make_node("Sqrt", ["pre/p"], ["pre/mag"]),                                           # [N, 256, 385] bins × frames
        helper.make_node("Slice", ["pre/mag", "pre/s_start", "pre/s_end", "pre/s_axes"], ["pre/mag2"]),  # [N, H, W]
        helper.make_node("Slice", ["pre/mag2", "pre/f_start", "pre/f_end", "pre/f_axes", "pre/f_step"], ["pre/flip"]),
        helper.make_node("Mul", ["pre/flip", "pre/rowscale"], ["pre/img"]),                         # lowest 10 rows / 5
        helper.make_node("ReduceMax", ["pre/img"], ["pre/mx"], axes=[1, 2], keepdims=1),  # opset 17: axes attr
        helper.make_node("Mul", ["pre/img", "pre/c255"], ["pre/num"]),
        helper.make_node("Div", ["pre/num", "pre/mx"], ["pre/q"]),
        helper.make_node("Equal", ["pre/mx", "pre/zero"], ["pre/is0"]),                           # divNoNan
        helper.make_node("Where", ["pre/is0", "pre/zero", "pre/q"], ["pre/scaled"]),
        helper.make_node("Unsqueeze", ["pre/scaled", "pre/ax_last"], ["image"]),                   # [N, H, W, 1]
    ]
    for nd in nodes:
        nd.name = nd.output[0] + "_node"
    g = helper.make_graph(nodes, "chirpity_frontend",
                          [helper.make_tensor_value_info("audio", TensorProto.FLOAT, ["N", N])],
                          [helper.make_tensor_value_info("image", TensorProto.FLOAT, ["N", H, W, 1])], inits)
    return helper.make_model(g, opset_imports=[helper.make_opsetid("", OPSET)])


def build_chirpity(out, mid, folder):
    import tensorflow as tf
    import tf2onnx
    gd, inp, outp, dims = tfjs_graph_def(ASSETS / folder)
    H, W = dims[1], dims[2]
    net, _ = tf2onnx.convert.from_graph_def(gd, input_names=[inp], output_names=[outp], opset=OPSET)
    # name the network's input/output
    net = onnx.compose.add_prefix(net, "net/")
    net_in, net_out = net.graph.input[0].name, net.graph.output[0].name
    front = chirpity_frontend(H, W)
    front.ir_version = net.ir_version
    merged = onnx.compose.merge_models(front, net, io_map=[("image", net_in)])
    merged.graph.output[0].name  # noqa: B018
    # rename the output to "scores"
    for node in merged.graph.node:
        node.output[:] = ["scores" if o == net_out else o for o in node.output]
    merged.graph.output[0].name = "scores"
    del tf
    return finish(merged, out, mid)


# ---------------------------------------------------------------- geomodel

def build_geo(out):
    import tf2onnx
    m, _ = tf2onnx.convert.from_tflite(str(CACHE / "BirdNET_GLOBAL_6K_V2.4_MData_Model_FP16.tflite"), opset=OPSET)
    m.graph.input[0].name, old_in = "meta", m.graph.input[0].name
    old_out = m.graph.output[0].name
    for node in m.graph.node:
        node.input[:] = ["meta" if i == old_in else i for i in node.input]
        node.output[:] = ["scores" if o == old_out else o for o in node.output]
    m.graph.output[0].name = "scores"
    return finish(m, out, "birdnet-geo-v2.4", fp16=False)


# ---------------------------------------------------------------- common

def canonical_order(g):
    """Topological order with ties broken by a structural signature (op, attributes, what the inputs are), so the
    node order does not depend on how the converter happened to emit them. Identical initializers are merged first
    (tf2onnx merges equal constants only sometimes)."""
    graph_io = {v.name for v in list(g.input) + list(g.output)}
    first, alias = {}, {}
    for x in g.initializer:
        if x.name in graph_io:
            continue
        key = (x.data_type, tuple(x.dims), numpy_helper.to_array(x).tobytes())
        if key in first:
            alias[x.name] = first[key]
        else:
            first[key] = x.name
    if alias:
        kept = [x for x in g.initializer if x.name not in alias]
        del g.initializer[:]
        g.initializer.extend(kept)
        for n in g.node:
            n.input[:] = [alias.get(i, i) for i in n.input]
    # one storage form (raw_data) for every initializer: tf2onnx sometimes writes int64_data/float_data instead
    canon = [numpy_helper.from_array(numpy_helper.to_array(x), x.name) for x in g.initializer]
    del g.initializer[:]
    g.initializer.extend(canon)
    inits = {x.name: hashlib.sha256(repr((x.data_type, list(x.dims))).encode() + x.raw_data).hexdigest()
             for x in g.initializer}
    producer = {o: n for n in g.node for o in n.output}
    sig = {}

    def signature(n):
        k = id(n)
        if k not in sig:
            attrs = sorted((a.name, a.SerializeToString()) for a in n.attribute)
            parts = [n.op_type, n.domain, repr(attrs)]
            for x in n.input:
                if x in producer:
                    pn = producer[x]
                    parts.append(signature(pn) + f"#{list(pn.output).index(x)}")
                else:
                    parts.append(inits.get(x, "in:" + x))
            parts.append(str(len(n.output)))
            sig[k] = hashlib.sha256("|".join(parts).encode()).hexdigest()
        return sig[k]

    import sys as _sys
    _sys.setrecursionlimit(max(10000, _sys.getrecursionlimit()))
    for n in g.node:
        signature(n)
    # structurally identical nodes compute the same value: keep one (otherwise their order would be arbitrary)
    graph_out = {v.name for v in g.output}
    seen, out_alias, dup = {}, {}, set()
    for n in g.node:
        s = sig[id(n)]
        if s in seen and not (set(n.output) & graph_out):
            for o_old, o_new in zip(n.output, seen[s].output):
                out_alias[o_old] = o_new
            dup.add(id(n))
        else:
            seen.setdefault(s, n)
    if dup:
        kept = [n for n in g.node if id(n) not in dup]
        for n in kept:
            n.input[:] = [out_alias.get(i, i) for i in n.input]
        del g.node[:]
        g.node.extend(kept)
        return canonical_order(g)
    nodes = list(g.node)
    deps = {id(n): {id(producer[x]) for x in n.input if x in producer} for n in nodes}
    users = {id(n): [] for n in nodes}
    for n in nodes:
        for d in deps[id(n)]:
            users[d].append(n)
    import heapq
    ready = [(sig[id(n)], i, n) for i, n in enumerate(nodes) if not deps[id(n)]]
    heapq.heapify(ready)
    left = {id(n): len(deps[id(n)]) for n in nodes}
    out = []
    seq = len(nodes)
    while ready:
        _, _, n = heapq.heappop(ready)
        out.append(n)
        for u in users[id(n)]:
            left[id(u)] -= 1
            if left[id(u)] == 0:
                seq += 1
                heapq.heappush(ready, (sig[id(u)], seq, u))
    assert len(out) == len(nodes), "graph has a cycle"
    copies = [type(n)() for n in out]
    for c, n in zip(copies, out):
        c.CopyFrom(n)
    del g.node[:]
    g.node.extend(copies)


def canonical_names(model):
    """Reproducible files: tf2onnx numbers its generated names with a process-wide counter, so the same model gets
    different names depending on what was converted before. Rename every internal tensor and node in graph order.
    Graph inputs/outputs keep their names; front-end nodes keep their "pre/" or "MEL_SPEC" marker (FP16 block list)."""
    g = model.graph
    keep = {v.name for v in list(g.input) + list(g.output)}
    ren = {}
    canonical_order(g)

    def name(old, i):
        if old in keep or old == "":
            return old
        if old not in ren:
            mark = "pre/" if old.startswith("pre/") else "MEL_SPEC/" if "MEL_SPEC" in old else ""
            ren[old] = f"{mark}t{i}_{len(ren)}"
        return ren[old]

    # initializers: ordered and named by their first use (tf2onnx's own order depends on its counter names)
    inits = {x.name: x for x in g.initializer}
    first_use = {}
    for i, node in enumerate(g.node):
        for j, x in enumerate(node.input):
            if x in inits and x not in first_use:
                first_use[x] = (i, j)
    unused = sorted((k for k in inits if k not in first_use), key=lambda k: inits[k].SerializeToString())
    order = sorted(first_use, key=first_use.get) + unused
    for k in order:
        name(k, "c")
    ordered = [inits[k] for k in order]
    del g.initializer[:]
    g.initializer.extend(ordered)
    for x in g.initializer:
        x.name = ren.get(x.name, x.name)
    for i, node in enumerate(g.node):
        node.output[:] = [name(o, i) for o in node.output]
    for node in g.node:
        node.input[:] = [ren.get(x, x) for x in node.input]
    for i, node in enumerate(g.node):
        mark = "pre/" if node.name.startswith("pre/") else "MEL_SPEC/" if "MEL_SPEC" in node.name else ""
        node.name = f"{mark}n{i}_{node.op_type}"
    for vi in g.value_info:
        vi.name = ren.get(vi.name, vi.name)
    g.name = "nattraek"
    g.doc_string = ""


def finish(model, out, mid, fp16=True):
    """Dynamic batch axis, checks, FP32 + FP16 files. Returns {precision: path}.

    In the FP16 file the audio front ends (Chirpity's spectrogram, BirdNET's mel layer) stay float32: a 512-tap
    convolution over raw audio and the magnitude/power maths lose too much precision in float16, and they cost
    little next to the network."""
    for v in list(model.graph.input) + list(model.graph.output):
        d = v.type.tensor_type.shape.dim[0]
        d.ClearField("dim_value")
        d.dim_param = "N"
    # a graph output that other nodes also read (BirdNET's embeddings feed the classifier) gets its own Identity,
    # otherwise the FP16 conversion's float32 output cast would feed float32 into float16 nodes
    for o in model.graph.output:
        if any(o.name in n.input for n in model.graph.node):
            inner = o.name + "/inner"
            for n in model.graph.node:
                n.input[:] = [inner if i == o.name else i for i in n.input]
                n.output[:] = [inner if x == o.name else x for x in n.output]
            model.graph.node.append(helper.make_node("Identity", [inner], [o.name], name=o.name + "/out"))
    canonical_names(model)
    model.producer_name = "nattraek tools/convert"
    onnx.checker.check_model(model)
    files = {}
    p32 = out / f"{mid}.fp32.onnx"
    onnx.save(model, p32)
    files["fp32"] = p32
    if fp16:
        from onnxconverter_common import float16
        keep = [n.name for n in model.graph.node if n.name.startswith("pre/") or "MEL_SPEC" in n.name]
        m16 = float16.convert_float_to_float16(model, keep_io_types=True, disable_shape_infer=False,
                                               node_block_list=keep)
        p16 = out / f"{mid}.fp16.onnx"
        onnx.save(m16, p16)
        files["fp16"] = p16
    for k, p in files.items():
        print(f"  {p.name}: {p.stat().st_size / 2**20:.1f} MB")
    return files


MODELS = {
    "birdnet-v2.4": dict(build=build_birdnet, name="BirdNET V2.4", sample_rate=48000, window_samples=144000,
                         labels_from="birdnet-v2.4/labels.txt", output="probabilities", inputs=["audio"],
                         outputs=["scores", "embeddings"], embeddings=1024, kind="classifier",
                         source="BirdNET GLOBAL 6K V2.4 (Cornell Lab of Ornithology / TU Chemnitz); TF.js export via Chirpity"),
    "chirpity-nocmig-2024-12": dict(build=lambda o: build_chirpity(o, "chirpity-nocmig-2024-12", "nocmig-2024-12"),
                                    name="Chirpity Nocmig (2024-12)", sample_rate=24000, window_samples=72000,
                                    labels_from="nocmig-2024-12/labels.txt", output="probabilities",
                                    inputs=["audio"], outputs=["scores"], kind="classifier",
                                    source="Chirpity (Mattk70/Chirpity-Electron)"),
    "chirpity-nocmig-2023-05": dict(build=lambda o: build_chirpity(o, "chirpity-nocmig-2023-05", "nocmig-2023-05"),
                                    name="Chirpity Nocmig (2023-05)", sample_rate=24000, window_samples=72000,
                                    labels_from="nocmig-2023-05/labels.txt", output="probabilities",
                                    inputs=["audio"], outputs=["scores"], kind="classifier",
                                    source="Chirpity (Mattk70/Chirpity-Electron)"),
    "frognet-v1.0.2": dict(build=lambda o: build_birdnet(o, "frognet-v1.0.2", "frognet-v1.0.2"), name="FrogNET 1.0.2",
                           sample_rate=48000, window_samples=144000, labels_from="frognet-v1.0.2/labels.txt",
                           output="probabilities", inputs=["audio"], outputs=["scores", "embeddings"], embeddings=1024,
                           kind="classifier",
                           source="FrogNET 1.0.2 (Chirpity, chirpity.net): BirdNET V2.4 with a head for European amphibians"),
    "nighthawk-v0.3.1": dict(build=build_nighthawk, name="Nighthawk 0.3.1", sample_rate=22050, window_samples=22050,
                             labels_from="nighthawk-v0.3.1/labels.txt", output="probabilities", inputs=["audio"],
                             outputs=["scores"], kind="classifier", licence="CC BY-NC 4.0",
                             source="Nighthawk 0.3.1 (Van Doren et al., github.com/bmvandoren/Nighthawk)"),
    "birdnet-geo-v2.4": dict(build=build_geo, name="BirdNET geomodel V2.4", sample_rate=0, window_samples=0,
                             labels_from="birdnet-v2.4/labels.txt", output="probabilities", inputs=["meta"],
                             outputs=["scores"], kind="geo", companion_of="birdnet-v2.4", ep="cpu",
                             source="BirdNET GLOBAL 6K V2.4 MData model (Cornell Lab of Ornithology / TU Chemnitz)"),
}


def build_one(mid, out):
    """Converts one model in this process and prints its files as JSON (called in a fresh subprocess)."""
    files = MODELS[mid]["build"](out)
    print("FILES " + json.dumps({k: str(v) for k, v in files.items()}))


def run_isolated(mid, out):
    """Each model in its own Python process with a fixed hash seed: tf2onnx's output depends on set/dict iteration
    order and on process-wide name counters, so this is what makes the files byte-for-byte reproducible. oneDNN is
    off because its graph rewrites depend on the CPU (BirdNET differed on one CI runner, 2026-12-17)."""
    import os
    import subprocess
    env = dict(os.environ, PYTHONHASHSEED="0", CUDA_VISIBLE_DEVICES="", TF_CPP_MIN_LOG_LEVEL="3",
               TF_ENABLE_ONEDNN_OPTS="0")  # oneDNN graph rewrites depend on the CPU
    r = subprocess.run([sys.executable, __file__, "--build-one", mid, "--out", str(out)], env=env,
                       capture_output=True, text=True)
    sys.stderr.write(r.stderr[-4000:] if r.returncode else "")
    if r.returncode:
        sys.exit(f"conversion of {mid} failed")
    for line in r.stdout.splitlines():
        if line.startswith("FILES "):
            return {k: pathlib.Path(v) for k, v in json.loads(line[6:]).items()}
        print(line)
    sys.exit(f"conversion of {mid} gave no files")


def main():
    if "--export-nighthawk-tfjs" in sys.argv:
        check_sources()
        export_nighthawk_tfjs()
        return
    if "--build-one" in sys.argv:
        i = sys.argv.index("--build-one")
        out = pathlib.Path(sys.argv[sys.argv.index("--out") + 1])
        build_one(sys.argv[i + 1], out)
        return
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "models"))
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--skip-validate", action="store_true")
    a = ap.parse_args()
    out = pathlib.Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    check_sources()
    man_path = out / "manifest.json"
    manifest = json.loads(man_path.read_text(encoding="utf-8")) if man_path.exists() else {"version": 1, "models": []}
    by_id = {m["id"]: m for m in manifest["models"]}
    for mid, spec in MODELS.items():
        if a.only and mid not in a.only:
            continue
        print(f"== {mid}")
        files = run_isolated(mid, out)
        labels = f"{mid}.labels.txt"
        shutil.copyfile(ASSETS / spec["labels_from"], out / labels)
        n_labels = len((out / labels).read_text(encoding="utf-8").splitlines())
        entry = {
            "id": mid, "name": spec["name"], "kind": spec["kind"],
            "sample_rate": spec["sample_rate"], "window_samples": spec["window_samples"],
            "classes": n_labels, "labels": labels, "labels_sha256": sha256(out / labels),
            "output": spec["output"], "inputs": spec["inputs"], "outputs": spec["outputs"],
            "files": [{"precision": k, "file": p.name, "sha256": sha256(p), "bytes": p.stat().st_size}
                      for k, p in files.items()],
            "licence": spec.get("licence", LICENCE), "source": spec["source"],
        }
        for k in ("embeddings", "companion_of", "ep"):
            if k in spec:
                entry[k] = spec[k]
        by_id[mid] = entry
    order = list(MODELS)
    manifest["models"] = sorted(by_id.values(), key=lambda m: order.index(m["id"]) if m["id"] in order else 99)
    man_path.write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print("wrote", man_path)
    if not a.skip_validate:
        import validate
        sys.exit(validate.main(["--models", str(out)] + (["--only", *a.only] if a.only else [])))


if __name__ == "__main__":
    sys.path.insert(0, str(HERE))
    main()
