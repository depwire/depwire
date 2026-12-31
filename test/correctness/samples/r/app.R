direct <- function(x) {
  x
}

passed <- function(x) {
  x
}

stored <- function(x) {
  x
}

unused <- function(x) {
  x
}

main <- function() {
  table <- list(step = stored)
  direct(1) + sapply(1, passed) + table$step(1)
}

main()
