"""A dropped WRITE ACK must never cause a duplicate actuator write."""
from types import SimpleNamespace

import pytest

from fabrication.assembly.debug_console import torque_control as tc


@pytest.mark.parametrize('address,value,length', [(40,1,1),(42,2300,2),(46,32768|65,2),(55,1,1)])
def test_missing_write_ack_is_confirmed_by_exact_read_without_replay(monkeypatch,address,value,length):
    port=SimpleNamespace(port='TEST-ONLY');calls=[]
    data=list(value.to_bytes(length,'little'))
    replies=iter([None,{'error':0,'data':data}])
    def exchange(p,motor,instruction,params):
        calls.append((p,motor,instruction,params));return next(replies)
    monkeypatch.setattr(tc,'exchange',exchange)
    tc.write_register(port,1,address,value,length)
    assert [c[2:] for c in calls]==[(3,[address,*data]),(2,[address,length])]
    event=tc.write_readback_status()[-1]
    assert event['port']=='TEST-ONLY' and event['address']==address and event['value']==value


@pytest.mark.parametrize('readback', [None,{'error':0,'data':[0]}, {'error':32,'data':[1]},
                                    {'error':0,'data':[]}, {'error':0,'data':[1,0]}])
def test_unconfirmed_or_wrong_register_value_still_fails(monkeypatch,readback):
    calls=[];replies=iter([None,readback]);before=tc.write_readback_status()
    def exchange(*args):calls.append(args);return next(replies)
    monkeypatch.setattr(tc,'exchange',exchange)
    with pytest.raises(RuntimeError,match='回读也未确认'):
        tc.write_register(SimpleNamespace(port='TEST-ONLY'),1,40,1,1)
    assert len(calls)==2 and tc.write_readback_status()==before


def test_explicit_device_error_is_not_overridden_by_readback(monkeypatch):
    calls=[]
    def exchange(*args):calls.append(args);return {'error':32,'data':[]}
    monkeypatch.setattr(tc,'exchange',exchange)
    with pytest.raises(RuntimeError,match='失败'):
        tc.write_register(SimpleNamespace(port='TEST-ONLY'),1,40,1,1)
    assert len(calls)==1


def test_acknowledged_write_needs_no_extra_read(monkeypatch):
    calls=[]
    def exchange(*args):calls.append(args);return {'error':0,'data':[]}
    monkeypatch.setattr(tc,'exchange',exchange)
    tc.write_register(SimpleNamespace(port='TEST-ONLY'),1,40,1,1)
    assert len(calls)==1


def test_real_protocol_framing_reads_applied_goal_after_dropped_ack():
    from fabrication.assembly.debug_console.test_control_runtime import ServoPort
    class DropAck(ServoPort):
        def write(self,packet):
            super().write(packet)
            if packet[4]==3:self.reply=b''
    port=DropAck([1])
    tc.write_register(port,1,42,2110,2)
    assert port.writes==[(1,42,[62,8])]
    assert tc.word(tc.read_registers(port,1),42)==2110


def test_readback_evidence_has_a_fixed_memory_bound(monkeypatch):
    monkeypatch.setattr(tc,'exchange',lambda p,i,op,params: None if op==3 else {'error':0,'data':[1]})
    for i in range(40):tc.write_register(SimpleNamespace(port='TEST-ONLY'),1,40,1,1)
    assert len(tc.write_readback_status())==32
