"""Minimal stand-in for the tinytuya package, for tests. Devices come from the JSON file in $FAKE_TUYA."""
import json
import os

version = "fake"
_state = {}


def _devices():
    with open(os.environ["FAKE_TUYA"]) as f:
        return json.load(f)


class Device:
    def __init__(self, dev_id, address=None, local_key="", version=3.1, **kw):
        self.id, self.ip, self.key, self.version = dev_id, address, local_key, float(version)

    def set_socketTimeout(self, *_): pass
    def set_socketRetryLimit(self, *_): pass

    def _find(self):
        known_ip = [d for d in _devices() if d["ip"] == self.ip]
        if not known_ip:
            return None, {"Error": "Network Error: Unable to Connect", "Err": "901", "Payload": None}
        for d in known_ip:
            if d["id"] == self.id and d["key"] == self.key and float(d["version"]) == self.version:
                return d, None
        return None, {"Error": "Check device key or version", "Err": "914", "Payload": None}

    def status(self):
        d, err = self._find()
        if err:
            return err
        return {"devId": self.id, "dps": dict(_state.setdefault(self.id, d["dps"]))}

    def set_value(self, index, value, **kw):
        d, err = self._find()
        if err:
            return err
        _state.setdefault(self.id, dict(d["dps"]))[str(index)] = value
        return {"dps": {str(index): value}}
