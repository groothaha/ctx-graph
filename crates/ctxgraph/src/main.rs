fn main() {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let code = ctxgraph::cli::main(args);
    use std::io::Write;
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}
