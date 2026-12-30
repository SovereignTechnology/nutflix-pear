#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::Value;
use tokio::net::UdpSocket;

use super::*;

fn loopback() -> Config {
    Config {
        bind: Some("127.0.0.1:0".parse().unwrap()),
        stun: Vec::new(),
        allow_private: true,
        root: None,
    }
}

struct Dir(PathBuf);

impl Dir {
    fn new(tag: &str) -> Self {
        let mut n = [0u8; 8];
        getrandom::fill(&mut n).unwrap();
        let hex: String = n.iter().map(|b| format!("{b:02x}")).collect();
        let d = std::env::temp_dir().join(format!("rtc-test-{tag}-{hex}"));
        std::fs::create_dir_all(&d).unwrap();
        Self(d)
    }

    fn file(&self, name: &str, bytes: &[u8]) -> Segment {
        let path = self.0.join(name);
        std::fs::write(&path, bytes).unwrap();
        Segment {
            id: 0,
            path,
            size: bytes.len() as u64,
        }
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Bytes that would frame as commands at many natural cuts, and some that would not.
fn awkward(len: usize) -> Vec<u8> {
    let mut v = Vec::with_capacity(len);
    let mut i = 0u32;
    while v.len() < len {
        v.extend_from_slice(b"cstr");
        v.extend_from_slice(&i.to_be_bytes());
        v.extend_from_slice(b"cend");
        v.extend_from_slice(&[(i % 251) as u8; 37]);
        i += 1;
    }
    v.truncate(len);
    v
}

/// A handle's events as a test reads them. One poll can return several events, so those after
/// the one a wait took are kept for the next wait: dropping them lost a `have` that came back in
/// the same poll as `open` on a slow runner.
struct Feed<'a> {
    h: &'a RtcHandle,
    backlog: VecDeque<Value>,
}

impl<'a> Feed<'a> {
    fn new(h: &'a RtcHandle) -> Self {
        Self {
            h,
            backlog: VecDeque::new(),
        }
    }

    /// The first event matching `want`, polling up to 20 s; events before it are dropped.
    async fn wait_for(&mut self, what: &str, want: impl Fn(&Value) -> bool) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(i) = self.backlog.iter().position(&want) {
                return self.backlog.drain(..=i).next_back().unwrap();
            }
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(!left.is_zero(), "no {what} event in 20 s");
            let (events, _) = self
                .h
                .poll(left.min(Duration::from_secs(2)), 60_000)
                .await
                .unwrap();
            self.backlog.extend(events);
        }
    }
}

fn is(t: &str, peer: u32) -> impl Fn(&Value) -> bool + '_ {
    move |e| e["t"] == t && e["peer"] == peer
}

/// A connects to B: A offers, B answers, A accepts. Returns (A's peer id, B's peer id).
async fn connect(a: &RtcHandle, b: &RtcHandle, swarm: &str) -> (u32, u32) {
    let offer = a.offer(swarm.into()).await.unwrap();
    let answer = b.answer(swarm.into(), offer.sdp).await.unwrap();
    a.accept(offer.peer, answer.sdp).await.unwrap();
    (offer.peer, answer.peer)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_browser_shaped_peer_fetches_what_is_served() {
    let dir = Dir::new("serve");
    let seeder = RtcHandle::start(loopback()).await.unwrap();
    let viewer = RtcHandle::start(loopback()).await.unwrap();
    let swarm = "nfx/1/web/nfx:testnet:1:clip/720p";

    let body = awkward(300 * 1024 + 7);
    let mut s0 = dir.file("s0", &body);
    s0.id = 0;
    let mut s3 = dir.file("s3", b"tiny");
    s3.id = 3;
    assert_eq!(
        seeder.serve(swarm.into(), vec![s0], false).await.unwrap(),
        1
    );
    assert_eq!(seeder.serve(swarm.into(), vec![s3], true).await.unwrap(), 2);

    // The viewer dials the seeder, as a browser answering nobody but offering would.
    let (v_peer, s_peer) = connect(&viewer, &seeder, swarm).await;
    let mut v_events = Feed::new(&viewer);
    let mut s_events = Feed::new(&seeder);
    let open = v_events.wait_for("open", is("open", v_peer)).await;
    assert_eq!(open["dir"], "out");
    assert_eq!(open["swarm"], swarm);
    let have = v_events.wait_for("have", is("have", v_peer)).await;
    assert_eq!(have["ranges"], serde_json::json!([[0, 0], [3, 3]]));
    let open = s_events.wait_for("open", is("open", s_peer)).await;
    assert_eq!(open["dir"], "in");
    // Pear #123: each side's last datagram came from the other's socket.
    assert_eq!(viewer.path(v_peer).await.unwrap(), Some(seeder.local));
    assert_eq!(seeder.path(s_peer).await.unwrap(), Some(viewer.local));

    let got = viewer.get(v_peer, 0, MAX_SEGMENT).await.unwrap();
    assert_eq!(got.len(), body.len());
    assert!(got == body, "bytes differ");
    assert_eq!(viewer.get(v_peer, 3, 1024).await.unwrap(), b"tiny");

    // Not served: absent. Larger than max: too-large.
    assert_eq!(
        viewer.get(v_peer, 1, 1024).await.unwrap_err().code,
        "absent"
    );
    assert_eq!(
        viewer.get(v_peer, 0, 1000).await.unwrap_err().code,
        "too-large"
    );

    // A file that changed size since it was named is never sent.
    std::fs::write(dir.0.join("s3"), b"tinier").unwrap();
    assert_eq!(
        viewer.get(v_peer, 3, 1024).await.unwrap_err().code,
        "absent"
    );

    // Serving more re-announces it.
    let mut s5 = dir.file("s5", b"five");
    s5.id = 5;
    seeder.serve(swarm.into(), vec![s5], true).await.unwrap();
    let have = v_events
        .wait_for("re-announced have", |e| {
            e["t"] == "have"
                && e["peer"] == v_peer
                && e["ranges"].as_array().is_some_and(|r| r.len() == 3)
        })
        .await;
    assert_eq!(have["ranges"], serde_json::json!([[0, 0], [3, 3], [5, 5]]));

    // Either side may fetch: the seeder asks the viewer, which serves nothing.
    assert_eq!(
        seeder.get(s_peer, 0, 1024).await.unwrap_err().code,
        "absent"
    );

    // Hanging up closes it here at once.
    assert!(viewer.hangup(v_peer).await.unwrap());
    let closed = v_events.wait_for("closed", is("closed", v_peer)).await;
    assert_eq!(closed["why"], "hangup");
    assert_eq!(
        viewer.get(v_peer, 0, 1024).await.unwrap_err().code,
        "no-peer"
    );
    assert_eq!(viewer.path(v_peer).await.unwrap_err().code, "no-peer");

    viewer.stop().await;
    seeder.stop().await;
}

/// Nutflix #142 (NFX-10 §6.10): a page that offered opens an `nfx-files/1` channel beside the
/// first, once that is open. The helper serves no start-up files: it closes that channel and
/// the connection goes on. Another file channel, or a second channel of any other label, still
/// drops the peer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pages_file_channel_is_closed_and_the_connection_goes_on() {
    let dir = Dir::new("file-channel");
    let seeder = RtcHandle::start(loopback()).await.unwrap();
    let page = RtcHandle::start(loopback()).await.unwrap();
    let swarm = "nfx/1/web/nfx:testnet:1:clip/720p";
    let mut s0 = dir.file("s0", b"segment");
    s0.id = 0;
    seeder.serve(swarm.into(), vec![s0], false).await.unwrap();

    let (p_peer, s_peer) = connect(&page, &seeder, swarm).await;
    let mut p_events = Feed::new(&page);
    let mut s_events = Feed::new(&seeder);
    p_events.wait_for("open", is("open", p_peer)).await;
    s_events.wait_for("open", is("open", s_peer)).await;

    // The file channel: the seeder closes it, and the first channel serves as before.
    page.channel(p_peer, "nfx-files/1").await.unwrap();
    p_events
        .wait_for("file channel closed", is("test-channel-closed", p_peer))
        .await;
    assert_eq!(page.get(p_peer, 0, 1024).await.unwrap(), b"segment");
    assert_eq!(seeder.path(s_peer).await.unwrap(), Some(page.local));

    // Another file channel on the same connection is a second channel.
    page.channel(p_peer, "nfx-files/1").await.unwrap();
    let closed = s_events.wait_for("closed", is("closed", s_peer)).await;
    assert_eq!(closed["why"], "second-channel");
    // The page's end goes too before the next connection: the two helpers have one socket each,
    // so a connection left open here would send from the address the next one uses.
    let _ = page.hangup(p_peer).await;
    p_events.wait_for("closed", is("closed", p_peer)).await;

    // So is a second channel of any other label, with no file channel before it.
    let (p_peer, s_peer) = connect(&page, &seeder, swarm).await;
    p_events.wait_for("open", is("open", p_peer)).await;
    s_events.wait_for("open", is("open", s_peer)).await;
    page.channel(p_peer, "webtorrent").await.unwrap();
    let closed = s_events.wait_for("closed", is("closed", s_peer)).await;
    assert_eq!(closed["why"], "second-channel");

    page.stop().await;
    seeder.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requests_are_checked_and_bounded() {
    let h = RtcHandle::start(loopback()).await.unwrap();
    let swarm = "nfx/1/web/x:y/r";
    assert_eq!(
        h.answer(swarm.into(), "not sdp".into())
            .await
            .unwrap_err()
            .code,
        "bad-request"
    );
    assert_eq!(
        h.answer("".into(), "v=0".into()).await.unwrap_err().code,
        "bad-request"
    );
    assert_eq!(
        h.answer(swarm.into(), "x".repeat(MAX_SDP + 1))
            .await
            .unwrap_err()
            .code,
        "bad-request"
    );
    assert_eq!(h.get(1, 0, 0).await.unwrap_err().code, "bad-request");
    assert_eq!(h.get(1, 0, 1).await.unwrap_err().code, "no-peer");
    assert_eq!(h.accept(1, "v=0".into()).await.unwrap_err().code, "no-peer");
    let relative = Segment {
        id: 0,
        path: "relative".into(),
        size: 1,
    };
    assert_eq!(
        h.serve(swarm.into(), vec![relative], false)
            .await
            .unwrap_err()
            .code,
        "bad-request"
    );

    // At most MAX_PER_SWARM connections in one swarm.
    for _ in 0..MAX_PER_SWARM {
        h.offer(swarm.into()).await.unwrap();
    }
    assert_eq!(h.offer(swarm.into()).await.unwrap_err().code, "busy");
    // Another swarm still has room.
    let other = h.offer("nfx/1/web/x:y/r2".into()).await.unwrap();
    assert!(other.candidates >= 1);
    // An offer waiting for its answer is not open: no fetch yet.
    assert_eq!(h.get(other.peer, 0, 1).await.unwrap_err().code, "not-open");
    // One poll at a time.
    let (a, b) = tokio::join!(
        h.poll(Duration::from_millis(300), 1000),
        h.poll(Duration::from_millis(300), 1000)
    );
    assert!(a.is_err() != b.is_err(), "exactly one poll is refused");
    h.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_public_mapping_comes_from_stun() {
    // A STUN server on loopback that reports a public-looking address.
    let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let at = server.local_addr().unwrap();
    // Global, so it is shown (a documentation address would be filtered like a private one).
    let public: SocketAddr = "1.2.3.4:40000".parse().unwrap();
    let srv = tokio::spawn(async move {
        let mut buf = [0u8; 512];
        loop {
            let Ok((n, from)) = server.recv_from(&mut buf).await else {
                return;
            };
            if n >= 20 && buf[0..2] == [0, 1] {
                let tx: stun::TxId = buf[8..20].try_into().unwrap();
                let r = stun::tests::response(&tx, public, None);
                let _ = server.send_to(&r, from).await;
            }
        }
    });
    let h = RtcHandle::start(Config {
        bind: Some("127.0.0.1:0".parse().unwrap()),
        stun: vec![at.to_string()],
        allow_private: false,
        root: None,
    })
    .await
    .unwrap();
    assert_eq!(h.mapped, Some(public));
    let status = h.status().await.unwrap();
    assert_eq!(status["mapped"], public.to_string());

    // Without allow_private the loopback host is kept out of what is shown; the mapping is
    // the one candidate.
    let offer = h.offer("nfx/1/web/a:b/c".into()).await.unwrap();
    assert_eq!(offer.candidates, 1);
    assert!(offer.sdp.contains("1.2.3.4 40000 typ srflx"));
    assert!(!offer.sdp.contains("127.0.0.1"));
    h.stop().await;
    srv.abort();
}

#[test]
fn each_stun_server_is_asked_in_the_sockets_family() {
    let a = |s: &str| s.parse::<SocketAddr>().unwrap();
    let (ours, public4, public6) = (a("1.2.3.4:3478"), a("5.6.7.8:3478"), a("[2606::1]:3478"));
    // A dual-stack name that lists IPv6 first keeps its IPv4 address; one that did not resolve,
    // and one without the family, is left out. The order given is kept.
    let resolved = [vec![ours], vec![public6, public4], vec![], vec![public6]];
    assert_eq!(servers_for(&resolved, true), [ours, public4]);
    assert_eq!(servers_for(&resolved, false), [public6, public6]);
    assert!(servers_for(&[], true).is_empty());
}

/// The list stands in for one server that is down: the first never answers, the second does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_silent_stun_server_does_not_cost_the_mapping() {
    let silent = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let at = server.local_addr().unwrap();
    let public: SocketAddr = "1.2.3.4:40000".parse().unwrap();
    let srv = tokio::spawn(async move {
        let mut buf = [0u8; 512];
        while let Ok((n, from)) = server.recv_from(&mut buf).await {
            if n >= 20 && buf[0..2] == [0, 1] {
                let tx: stun::TxId = buf[8..20].try_into().unwrap();
                let r = stun::tests::response(&tx, public, None);
                let _ = server.send_to(&r, from).await;
            }
        }
    });
    let t = std::time::Instant::now();
    let h = RtcHandle::start(Config {
        bind: Some("127.0.0.1:0".parse().unwrap()),
        stun: vec![silent.local_addr().unwrap().to_string(), at.to_string()],
        allow_private: false,
        root: None,
    })
    .await
    .unwrap();
    assert_eq!(h.mapped, Some(public));
    // The first answer ends the round; the silent server is not waited out.
    assert!(t.elapsed() < STUN_WAIT);
    h.stop().await;
    srv.abort();
}

#[tokio::test]
async fn start_needs_an_address() {
    let err = RtcHandle::start(Config {
        bind: None,
        stun: Vec::new(),
        allow_private: false,
        root: None,
    })
    .await
    .err()
    .unwrap();
    assert_eq!(err.code, "bad-request");
    let five = (0..5).map(|i| format!("127.0.0.1:{}", 3478 + i)).collect();
    let err = RtcHandle::start(Config {
        bind: Some("127.0.0.1:0".parse().unwrap()),
        stun: five,
        allow_private: true,
        root: None,
    })
    .await
    .err()
    .unwrap();
    assert_eq!(err.code, "bad-request");
}

#[test]
fn ranges_and_announcements_are_bounded() {
    let ids: BTreeSet<u64> = [0, 1, 2, 5, 7, 8].into_iter().collect();
    assert_eq!(ranges(&ids), (vec![[0, 2], [5, 5], [7, 8]], false));
    let many: BTreeSet<u64> = (0..2000).map(|i| i * 2).collect();
    let (r, more) = ranges(&many);
    assert_eq!(r.len(), MAX_RANGES);
    assert!(more);
    let ids = announceable((0..300 * 256).map(|i| i as u64));
    assert_eq!(ids.len(), 255 * 256);
}

/// Poll `rtc-status` until `held` is 0 (at most 10 s).
async fn wait_held_zero(h: &RtcHandle) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let held = h.status().await.unwrap()["held"].as_u64().unwrap();
        if held == 0 {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "held stuck at {held}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeated_requests_never_pin_memory() {
    let dir = Dir::new("dup");
    let seeder = RtcHandle::start(loopback()).await.unwrap();
    let viewer = RtcHandle::start(loopback()).await.unwrap();
    let swarm = "nfx/1/web/x:dup/r";
    let body = awkward(1024 * 1024);
    seeder
        .serve(swarm.into(), vec![dir.file("s0", &body)], false)
        .await
        .unwrap();
    let (v_peer, s_peer) = connect(&viewer, &seeder, swarm).await;
    Feed::new(&viewer)
        .wait_for("have", is("have", v_peer))
        .await;

    // The same request number three times over, as a hostile peer could: each replaces the
    // last, and no read started for an older one may keep its bytes counted.
    for _ in 0..3 {
        viewer
            .raw(
                v_peer,
                Command::Request {
                    id: 0,
                    request: 7,
                    from: 0,
                },
            )
            .await
            .unwrap();
    }
    wait_held_zero(&seeder).await;
    // The connection still serves, and holds nothing once done.
    assert!(viewer.get(v_peer, 0, MAX_SEGMENT).await.unwrap() == body);
    wait_held_zero(&seeder).await;

    // The status lists the connection; `have` repeats what the peer announced.
    let status = seeder.status().await.unwrap();
    let peers = status["peers"].as_array().unwrap();
    assert!(
        peers
            .iter()
            .any(|p| p["peer"] == s_peer && p["open"] == true && p["dir"] == "in")
    );
    let have = viewer.have(v_peer).await.unwrap();
    assert_eq!(have["ranges"], serde_json::json!([[0, 0]]));
    assert_eq!(viewer.have(999).await.unwrap_err().code, "no-peer");

    viewer.stop().await;
    seeder.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_ends_a_waiting_poll() {
    let h = std::sync::Arc::new(RtcHandle::start(loopback()).await.unwrap());
    let waiting = {
        let h = h.clone();
        tokio::spawn(async move { h.poll(Duration::from_secs(20), 1000).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    h.stop().await;
    let r = tokio::time::timeout(Duration::from_secs(3), waiting)
        .await
        .expect("the poll returned")
        .unwrap();
    assert_eq!(r.unwrap_err().code, "not-ready");
    assert_eq!(
        h.offer("nfx/1/web/a:b/c".into()).await.unwrap_err().code,
        "not-ready"
    );
}

#[test]
fn files_are_read_from_the_asked_offset_only() {
    let dir = Dir::new("read");
    let seg = dir.file("f", b"0123456789");
    assert_eq!(read_from(&seg.path, 10, 0, None).unwrap(), b"0123456789");
    assert_eq!(read_from(&seg.path, 10, 7, None).unwrap(), b"789");
    assert!(read_from(&seg.path, 10, 10, None).is_none());
    assert!(read_from(&seg.path, 11, 0, None).is_none());
    assert!(read_from(&dir.0, 0, 0, None).is_none());
    // Under a root only, symlinks resolved.
    let root = std::fs::canonicalize(&dir.0).unwrap();
    assert!(read_from(&seg.path, 10, 0, Some(&root)).is_some());
    let other = Dir::new("read-other");
    let outside = other.file("g", b"0123456789");
    assert!(read_from(&outside.path, 10, 0, Some(&root)).is_none());
    #[cfg(unix)]
    {
        let link = dir.0.join("link");
        std::os::unix::fs::symlink(&outside.path, &link).unwrap();
        assert!(read_from(&link, 10, 0, Some(&root)).is_none());
    }
}

thread_local! {
    /// What the next `read_from` on this thread runs between its look at a path and its open.
    static BEFORE_OPEN: std::cell::Cell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::Cell::new(None) };
}

pub(super) fn before_open() {
    if let Some(run) = BEFORE_OPEN.take() {
        run();
    }
}

#[cfg(unix)]
#[test]
fn a_link_put_in_a_checked_path_does_not_lead_out_of_the_root() {
    let other = Dir::new("swap-other");
    let outside = other.file("f", b"elsewhere!");
    // In place of the file itself, and of a directory above it.
    let read = [("d/f", &outside.path), ("d", &other.0)].map(|(name, to)| {
        let dir = Dir::new("swap");
        let root = std::fs::canonicalize(&dir.0).unwrap();
        std::fs::create_dir(dir.0.join("d")).unwrap();
        let seg = dir.file("d/f", b"0123456789");
        let (at, to) = (dir.0.join(name), to.clone());
        BEFORE_OPEN.set(Some(Box::new(move || {
            std::fs::rename(&at, at.with_extension("was")).unwrap();
            std::os::unix::fs::symlink(to, at).unwrap();
        })));
        read_from(&seg.path, 10, 0, Some(&root))
    });
    assert_eq!(read, [None, None]);
}

#[test]
fn messages_quoting_a_remote_are_cut() {
    let e = fail("bad-request", "é".repeat(MAX_MSG));
    assert!(e.msg.len() <= MAX_MSG);
}

#[tokio::test]
async fn only_files_under_root_are_served() {
    let store = Dir::new("root");
    let elsewhere = Dir::new("elsewhere");
    let h = RtcHandle::start(Config {
        root: Some(store.0.clone()),
        ..loopback()
    })
    .await
    .unwrap();
    let inside = store.file("a", b"aa");
    assert_eq!(h.serve("s".into(), vec![inside], false).await.unwrap(), 1);
    let outside = elsewhere.file("b", b"bb");
    assert_eq!(
        h.serve("s".into(), vec![outside], true)
            .await
            .unwrap_err()
            .code,
        "bad-request"
    );
    let missing = Segment {
        id: 1,
        path: store.0.join("missing"),
        size: 1,
    };
    assert_eq!(
        h.serve("s".into(), vec![missing], true)
            .await
            .unwrap_err()
            .code,
        "bad-request"
    );
    assert!(
        RtcHandle::start(Config {
            root: Some("relative".into()),
            ..loopback()
        })
        .await
        .is_err()
    );
    h.stop().await;
}
