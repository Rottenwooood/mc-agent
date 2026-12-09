package com.mcagent.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/** Wire-shape helpers for the TCP JSON-Lines client control protocol. */
public final class Wire {

    private Wire() {}

    /** A raw accepted control receipt: never a success judgement. */
    public static JsonObject accepted(String note) {
        JsonObject o = base();
        o.addProperty("accepted", true);
        o.addProperty("code", "ok");
        o.addProperty("level", "observed");
        if (note != null) o.addProperty("note", note);
        return o;
    }

    /** A cancelled control receipt (accepted: true, code: cancelled). */
    public static JsonObject cancelled(String note) {
        JsonObject o = base();
        o.addProperty("accepted", true);
        o.addProperty("code", "cancelled");
        o.addProperty("level", "observed");
        if (note != null) o.addProperty("note", note);
        return o;
    }

    /** A raw rejected control receipt (the request was understood but not carried out). */
    public static JsonObject rejected(String note) {
        JsonObject o = base();
        o.addProperty("accepted", false);
        o.addProperty("level", "sent");
        if (note != null) o.addProperty("note", note);
        return o;
    }

    /** A raw rejected control receipt with an explicit structured receipt code. */
    public static JsonObject rejected(String code, String note) {
        JsonObject o = rejected(note);
        if (code != null && !code.isEmpty()) o.addProperty("code", code);
        return o;
    }

    public static JsonObject result(JsonElement value) {
        JsonObject o = base();
        o.add("result", value);
        return o;
    }

    public static JsonObject error(String message) {
        JsonObject o = new JsonObject();
        o.addProperty("ok", false);
        o.addProperty("error", message == null ? "unknown" : message);
        return o;
    }

    private static JsonObject base() {
        JsonObject o = new JsonObject();
        o.addProperty("ok", true);
        return o;
    }

    public static JsonArray vec(double x, double y, double z) {
        JsonArray a = new JsonArray();
        a.add(x);
        a.add(y);
        a.add(z);
        return a;
    }
}
