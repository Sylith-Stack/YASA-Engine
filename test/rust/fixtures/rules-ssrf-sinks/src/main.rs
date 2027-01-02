fn call_clients(input: String) {
    let url = format!("http://{}", input);

    let client = reqwest::Client::new();
    let _ = client.request(reqwest::Method::GET, &url);

    let ureq_agent: ureq::Agent = ureq::builder().build();
    let _ = ureq_agent.get(&url).call();

    let blocking: reqwest::blocking::Client = reqwest::blocking::Client::new();
    let _ = blocking.get(&url).send();
    let _ = blocking.request(reqwest::Method::GET, &url).send();

    let awc_client: awc::Client = awc::Client::new();
    let _ = awc_client.get(&url);

    let surf_client: surf::Client = surf::Client::new();
    let _ = surf_client.get(&url);

    let isahc_client: isahc::HttpClient = isahc::HttpClient::new().unwrap();
    let _ = isahc_client.get(&url);

    let _ = attohttpc::get(&url);
    let _ = minreq::get(&url);
}

fn main() {
    let input = std::env::args().nth(1).unwrap_or_default();
    call_clients(input);
}