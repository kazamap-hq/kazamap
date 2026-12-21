//! File source that fetches what rendering needs (MVT, fonts, sprites).
//!
//! Fetches the style URLs as they are. Before handing a style over, the tile-server rewrites tile URLs to its own internal route.
//! The worker holds no state, so caching is left to the tile-server multi-level cache.
//! Fetching runs on dedicated threads so that the run loop of the rendering thread is not blocked.

use std::io::Read;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

use maplibre_native::file_source::{ErrorReason, Response};
use maplibre_native::{FileSource, RequestHandle, ResourceRequest, Responder};

struct Job {
    url: String,
    responder: Responder,
}

pub struct HttpSource {
    jobs: Mutex<Sender<Job>>,
}

impl HttpSource {
    pub fn new(threads: usize) -> Self {
        let (tx, rx) = channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        // Tiles must always be produced, so no read timeout is set; only a failure to connect gives up early.
        let agent = ureq::AgentBuilder::new().timeout_connect(std::time::Duration::from_secs(10)).build();
        for _ in 0..threads.max(1) {
            let rx = Arc::clone(&rx);
            let agent = agent.clone();
            thread::spawn(move || run(&rx, &agent));
        }
        Self { jobs: Mutex::new(tx) }
    }
}

fn run(rx: &Mutex<Receiver<Job>>, agent: &ureq::Agent) {
    loop {
        let job = match rx.lock().expect("fetch queue").recv() {
            Ok(job) => job,
            Err(_) => return,
        };
        job.responder.complete(fetch(agent, &job.url));
    }
}

fn fetch(agent: &ureq::Agent, url: &str) -> Response {
    match agent.get(url).call() {
        // Empty tile (the tile-server answers 204).
        Ok(res) if res.status() == 204 => Response::no_content(),
        Ok(res) => {
            let mut body = Vec::new();
            match res.into_reader().read_to_end(&mut body) {
                Ok(_) => Response::data(body),
                Err(e) => Response::error(ErrorReason::Connection, e.to_string()),
            }
        }
        Err(ureq::Error::Status(404, _)) => Response::error(ErrorReason::NotFound, url.to_string()),
        Err(ureq::Error::Status(code, _)) if code >= 500 => Response::error(ErrorReason::Server, format!("{code} {url}")),
        Err(ureq::Error::Status(code, _)) => Response::error(ErrorReason::Other, format!("{code} {url}")),
        Err(e) => Response::error(ErrorReason::Connection, e.to_string()),
    }
}

impl FileSource for HttpSource {
    fn can_request(&self, request: &ResourceRequest) -> bool {
        request.url.starts_with("http://") || request.url.starts_with("https://")
    }

    fn request(&self, request: ResourceRequest, responder: Responder) -> RequestHandle {
        let job = Job { url: request.url, responder };
        if let Err(e) = self.jobs.lock().expect("fetch queue").send(job) {
            e.0.responder.complete(Response::error(ErrorReason::Other, "fetch workers are gone"));
            return RequestHandle::Done;
        }
        // Even when cancelled the fetch runs to the end and the response is dropped (complete is safe after cancellation).
        RequestHandle::pending(|| {})
    }
}
