// What CloudFront adds to requests for the site API (M8): the secret the API
// requires (an origin custom header, which replaces any a viewer sends), and
// the viewer's Host, copied by a viewer-request function, since the function
// URL replaces Host with its own.
export const SECRET_HEADER = 'x-passa-origin';
export const HOST_HEADER = 'x-passa-host';
